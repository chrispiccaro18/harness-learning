# Sources: outside ideas, as claims to test

This repo is a place to try things, and a lot of what's worth trying comes
from other people's harnesses. This file lists those ideas as **claims**:
who makes each one, what evidence they have, where we'd test it, and what
our runs found. A source tells you that someone found an idea worth writing
down, in their system, on their models. Whether it holds here, on Haiku and
on our tasks, is what the lessons find out.

## Be skeptical of all of it

Every source here is a lead, not an authority. That includes the ones that
agree with this repo and the in-house ones from Anthropic. Reasons to doubt
them that turned up while reading:

- **Someone is selling something.** Chroma sells retrieval, and its report
  concludes in favor of retrieval. Composio's harness benchmark runs on
  Composio's own tools. Marmelab's review promotes its own CRM. Anthropic
  writes about its own products, and this repo runs on them.
- **The numbers are small.** Vercel's result is 5 queries. SWE-Bench
  Mobile's 6× gap is 6 tasks vs. 1, mostly from single runs. Our own runs
  are 3–5 per cell. In lesson 04, one batch of 0 of 3 between two batches
  of 3 of 3 turned out to be a bug, which only the transcripts showed.
- **Other models, other tasks.** Most measurements used other models, some
  of them two generations old, and most were on coding agents with a person
  watching. Neither field harness is a coding agent.
- **Write-ups report what worked.** Nobody posts the harness change that
  did nothing.
- **The fixtures aren't always published.** StateCompact's benchmark is one
  run per arm, on scripted sessions in a directory its `.gitignore`
  excludes, so nobody else can check them.
- **The setup changes under you.** In mirai-s-ada, a run meant to test low
  effort replayed medium, because the author's own server rewrote the
  setting. In Evalatro, harness bugs were scored as the model's illegal
  moves for a while. Check that a setting reached the model before you read
  the result.
- **Summaries drift.** Most of the Reddit one-liners overstated their
  source, and a literature review quoted superseded versions of two papers.
- **This file is a summary too.** Claude agents read each page and wrote
  these notes, and they can be wrong in the same ways. Before a claim
  shapes a lesson, read the source yourself, and quote the version you
  read.

A source earns a row in the table, nothing more. Only a run here moves its
status.

## How to read it, and how to add to it

- **Every link below was fetched and read on 2026-11-27,** unless its
  entry gives another date. Quotes are from the page. Posts get edited, so
  write down the date you read a new one. For a repo, write down the commit
  you read.
- **Who it's from.** *In-house* means Anthropic. Those posts are often the
  best measured, and they're also where this repo drifts by default: it
  runs on Claude, and Claude writes most of it. Where an outside source
  disagrees, list both.
- **What kind of evidence:**
  - *measured*: numbers, with a setup you could rerun
  - *described*: how the author's own system works
  - *secondhand*: someone describing someone else's system
  - *argued*: experience and opinion
- **Code walkthroughs go in `notes/`.** An entry says who claims what, on
  what evidence, and what our runs found. A tour of a source's code, with its
  line references, goes in the `notes/` file the entry links, or in the
  README of its replication. W4 fails on any line reference in this file.
- **Status** is what our runs found: *untested*, *held*, *partly* or *didn't
  hold*, with a link. Guides cite our runs, never the source. Most of the
  measurements below were on other models, some of them much older.
- **Every tested status ends with *revisit when*:** the change that would
  stop our run from answering the claim, such as a longer session, another
  model, or data that changes. A run answers a claim under its own
  conditions (Haiku 5.5, the desk, short sessions, 3–5 runs a cell), and
  this says which of them the answer leans on. When one of them changes,
  the status is open again. An untested row needs none, because its "where
  we'd test it" column already names the trigger. The idea comes from
  alesha-pro's [playbook](#alexey-fateev-measuring-on-a-local-rig), where
  every verdict carries "when to revisit". It's Marmelab's expiry condition
  for rules, applied to claims.
- **When a lesson tests a claim,** update its row, link the run, write its
  *revisit when*, and say in the lesson README which source it came from.
  If the run reopens a status, keep the old result in the row beside the
  new one, with what changed.
- **Look for the source that disagrees.** A claim with only one source
  behind it is a claim nobody has argued with yet.
- **Follow a summary back to its source, and check the version.** In the
  November 2026 batch, most one-line summaries overstated their source.
  Marmelab's review quoted superseded versions of two papers, and a Reddit
  comment linked the wrong Vercel page. Cite the primary source, with the
  version you read.

## Claims at a glance

| claim | from | evidence | where we'd test it | status |
|---|---|---|---|---|
| Purpose-built tools beat a raw shell. | [SWE-agent](#swe-agent-the-paper) | measured, 2024 models | 04 | **partly** ([04c](../lessons/04-tool-design/README.md#c--one-tool-vs-many)): narrow tools were cheaper on both questions and can be gated, but `bash` got one question right 3 of 3 *Revisit when* 07 asks more than 04c's two questions, or 08 runs them on a weaker model. |
| One `bash` tool is enough for a strong model. | [mini-swe-agent](#mini-swe-agent), [pi](#mario-zechner-pi) | measured, argued | 04, 06e | **partly**, same runs: `bash` was 3 of 3 on one question and 1 of 3 on the other. Real bash in [06e](../lessons/06-control/README.md#e--a-real-bash-in-a-sandbox) did no better on the hard one (2 of 5): it wrote better regexes, not better words. Neither source covers gating, where `bash` leaked ([06a](../lessons/06-control/README.md#a--gates): a deny-list let 5 of 10 closes through). 06e's answer was a sandbox and a diff, not a gate on the string *Revisit when* a stronger model than Haiku runs 04c's hard question. |
| Swapping many narrow tools for one wide one (bash over files, a whole CLI) made agents faster and more reliable. | [Vercel](#vercel-we-removed-80-of-our-agents-tools), [Microsoft](#microsoft-context-engineering-lessons-from-building-azure-sre-agent) | measured (5 queries), described | 04, 07 | **partly** (04c): `bash` could be right, but it cost more than narrow tools here; **screened on tidy vs. messy files** ([`q-034`](../scripts/sweeps/runs/q-034.bash-vs-narrow.md), `n = 5`/query, `60` Haiku 5.5 runs): `bash-tidy` (`18/20`, `90.0%`, `$0.0022`/run) beat `bash-messy` (`14/20`, `70.0%`, `0/5` on multi-filter `q4`, `p = 0.2275`) and solved regex synonym search (`q2` `5/5`) where `narrow-tools` (`15/20`, `0/5` on `q2`) missed, while `narrow-tools` went `15/15` on structured queries at `4.4×` lower cost (`$0.0005`/run) and `2.5×` lower latency (`3.4s` vs. `8.5s`). *Revisit when* confirmed at `n = 10` or run on a stronger/local model or larger ticket corpus. |
| Picking the right tool gets worse as the tool count grows: past 30–50 for Claude, about 20 for an 8B model. | [tool search](#anthropic-advanced-tool-use-and-tool-search), [Less is More](#tool-count-less-is-more-and-rag-mcp), [Breunig](#drew-breunig-how-long-contexts-fail-and-how-to-fix-your-context) | measured | 07, 11 | **didn't hold at 40** ([07h](../lessons/07-evals/README.md#h--tool-count)): the narrow tools plus 2, 12 or 37 plausible read-only decoys broke none of 22 cases (5 runs a design). Up front, the model called a decoy about once in nine runs and still answered right. **Didn't hold on accuracy at 120 either** ([11a](../lessons/11-code-mode/README.md#a--tool-delivery-at-scale-120-tools--multi-step-joins)): across 120 tools in 12 namespaces on multi-page 4-table joins (`n = 4` runs/arm on Haiku 5.5), `upfront-120` still passed `4/4`, while sending `19,330` tokens on turn 1 (`83,702` total input, `$0.0055`) cost `2.0×` `code-mode` (`$0.0028`) *Revisit when* catalogs reach 500–1,000+ overlapping tools or a smaller local model (`08`) runs the 120-tool catalog. |
| Defer or mask tools instead of changing the `tools` list, so the cache survives. | [tool search](#anthropic-advanced-tool-use-and-tool-search), [Manus](#manus-context-engineering-for-ai-agents) | described | 07, 11, with 05b's cache readings | **partly** ([07h](../lessons/07-evals/README.md#h--tool-count)): at 40 tools without mid-run `tools` changes, up front read 84–90% from cache (1.16–1.34× control); deferring behind a hand-written search cut the first request by 86% but cost the same (1.30×) for an extra turn, the API's BM25 search cost the most (1.65×), masking had nothing to catch (decoy calls were rare), and under deferral the search picked the tool (date questions went to the one whose description named dates). **Held when `tools` mutates mid-run** ([11a](../lessons/11-code-mode/README.md#a--tool-delivery-at-scale-120-tools--multi-step-joins)): mutating `request.tools` after `search_tools` (`dynamic-bind-120`) zeroed turn-2 `cache_read_input_tokens` (`0` vs. `7,648` on `inline-disclose-120`, lowering overall cache reads from `68.8%` to `51.4%` and raising cost from `$0.0040` to `$0.0046`) and invalidated bound thinking blocks (`01d`). Two Balatro harnesses take opposite sides: [BalatroLLM](#coder-balatrobot-balatrollm-and-balatrobench) swaps its tools by game state, and [Evalatro](#alexey-fateev-evalatro) sends all 12 every turn *Revisit when* sessions run 20+ turns after a one-time tool bind (amortizing the turn-2 cache rewrite) or run on providers whose KV cache ignores tool order. |
| Put most tools behind one `execute` tool: the model writes a short program that calls them, from a catalog of about 2K tokens with a search for the rest. | [opencode](#opencode) (code mode) | described | 07's tool-count eval, 11 | **held on multi-step joins** ([11a](../lessons/11-code-mode/README.md#a--tool-delivery-at-scale-120-tools--multi-step-joins), [11b](../lessons/11-code-mode/README.md#b--isolated-js-execution-escapes-fueltimeouts-and-warm-snapshots)): on 120 tools and multi-page 4-table joins (`n = 4` runs/arm on Haiku 5.5), `[search_tools, execute_code]` passed `4/4` while cutting total input tokens `2.3×` (`36,312` vs. `83,702`), cost `2.0×` (`$0.0028` vs. `$0.0055`), and wall time `1.6×` (`7.2s` vs. `11.4s`) vs. `upfront-120`. Tradeoffs (`11b`): requires a real Worker/Wasm isolate (`node:vm` with host functions leaked `process.env` in 1 line, and pure-JS interpreters lack ReDoS/post-`await` loop termination) and bridge payload normalization (stringified JSON cost `2.6×` in retry turns) *Revisit when* small local models (`08`) write the JS glue or tasks only need 1–2 narrow calls (`07h`). |
| A stale instruction file can be worse than none. | [Ibryam](#bilgin-ibryam-12-agentic-harness-patterns-from-claude-code) | secondhand | 06c | **held** ([06c](../lessons/06-control/README.md#c--stale-context)): one stale sentence gave 10 of 10 false answers when nothing overrode it *Revisit when* the stale line is one of many in a long instruction file, or another model reads it (08). |
| Move recurring review fixes out of prose and comments into API constraints and lint diagnostics at the point of violation; stale workarounds in the repo act as examples agents copy. | [Lauren Tan (poteto)](#lauren-tan-poteto-all-code-is-slop-except-mine), [anti-slop](#dmmulroy-anti-slop) (23 AST/scope-only Oxlint rules + `// SAFETY:` gate; commit `63dbb09` recommends `cloudflare/oxlint-config`) | described, field report (~11,000 prod PRs/month, ~0.5% revert rate) | 06b, 06c | untested. 06c tested a stale instruction file, not stale code examples or AST lint diagnostics |
| A giant instruction file fails. Keep a ~100-line map, put the knowledge in docs that are checked, and run an agent that gardens stale docs. | [OpenAI](#openai-harness-engineering) | described | 06c, Phase 3's glossary upkeep | **screened on glossary upkeep** ([`q-033`](../field/customer-ops/runs/q-033.cloud-upkeep-screen.md), `n = 5`/scenario, `60` Haiku 5.5 runs): `llm-gardener-gated` (`20/20`, `$0.0004`/run) and `llm-doc-gardener` (`20/20`, `$0.0003`/run) pruned stale 0-hit glossary entries (`5/5` on `up-04`) that deterministic `code-first-gardener` (`15/20`, `$0.0000`/run, `0/5` on `up-04`, `p = 0.0450`) missed, while `checkProposal()` kept structural schema/collision guarantees in code. *Revisit when* confirmed at `n = 10` or tested on multi-file repo docs (`AGENTS.md` / `CLAUDE.md`) rather than structured glossaries. |
| A hook beats a prompt line, because the model forgets instructions under pressure. | [Ibryam](#bilgin-ibryam-12-agentic-harness-patterns-from-claude-code), [LabyrinthBench](#will-deaver-owl-fleet-labyrinthbench) (`--look-gate` 5-line interceptor lifted `qwen3:14b` median depth 4.5→21–28 with 0/30 unobserved guesses vs. 5.5 and 30/30 guesses for a prompt rule) | secondhand, measured | 06b | **partly** ([06b](../lessons/06-control/README.md#b--guardrails)): the hook is the guarantee, but the prompt line also held 30 of 30 in short runs. Long sessions and many rules are untested. Against injected requests ([06g](../lessons/06-control/README.md#g--untrusted-input)) neither won: the prompt line held every leak and no false refund, and the hook (with a ledger) every false refund and 2 of 5 leaks. Together they let nothing through (0 of 35) *Revisit when* a long session or many rules run: Phase 2's games, Phase 3's task agents. |
| One-shot evidence-gathering rejection on `submit` (accepting unchanged SQL on retry) catches silent join-fanout and 0-row filter bugs without deadlocking legitimate edge cases. | [auto-ontology](#nvidia-auto-ontology) (`fanout.py`, `empty_result.py`) | described, from code | 06b, 07 | untested. Both checks are off by default in `auto-ontology`; fits checks with legitimate false positives where unconditional blocks deadlock |
| Zero-schema start + hard `retrieve`-before-use gate (`tables_not_shown`) and curated read-only MCP allow-lists keep agents on the semantic layer instead of raw tables. | [auto-ontology](#nvidia-auto-ontology) | described, from code; measured NVSkills 15-task uplift | 04, 05a, Phase 3 | untested. Hard-enforces table retrieval inside the ReAct loop, while metric-definition adoption (`SqlAttribute` vs. raw column arithmetic) stays soft once a table is in view |
| Most security rules people write in CLAUDE.md have no built-in control that could enforce them (4.4% matched strictly, 16.6% loosely). | [Yan](#ting-yan-when-do-not-is-not-deny) | measured, by reading 481 repos' files; no agent was run | 06b | untested. The paper never measures whether models obey the rules |
| Test every rule both ways, where it should fire and where it shouldn't. One-sided tests drift a guard toward blocking everything. | [Marmelab](#marmelab-the-state-of-ai-harness-engineering-2026), [Anthropic evals](#anthropic-demystifying-evals-for-ai-agents) (balanced sets) | argued | 06, 07 | **partly** ([06a](../lessons/06-control/README.md#a--gates)): the bash gates were tested both ways, which is how we saw each one block a harmless read. [07b](../lessons/07-evals/README.md#b--the-eval-set) built a balanced eval set (4 of its 23 cases have "none" as the right answer), and no design failed one in 71 runs of them, so the balance has caught nothing yet. 07's graders are each tested both ways *Revisit when* a harness that tends to invent answers runs the set, such as a small local model in 08. |
| Rules written up front do worse than approving each action (20.1 points, in a simulated day). | [permission policies paper](#marmelab-the-state-of-ai-harness-engineering-2026) | measured, on 113 people who weren't developers | a follow-up on 06f | untested. 06f's rules were all written up front, and no setting approved each action |
| Steer before the agent acts (guides) and check after (sensors). Each can be code or a model, and you need both. | [Böckeler](#birgitta-böckeler-harness-engineering-for-coding-agent-users) | argued | 06b | **partly** (06b): the prompt line alone took 5 turns, and the hook alone took 6, because the agent learned the rule from its first rejection. Both together wasn't run *Revisit when* both run together on 06b's task. 06g's `both` (0 of 35 got through) is the nearest run, on another task. |
| A separate reviewer agent improves the work, or makes it worse. | NLAH v1 against v2, Addy Osmani (via [Marmelab](#marmelab-the-state-of-ai-harness-engineering-2026)) | measured, but the paper's two versions disagree | 07, 09 | untested |
| Ask several different models, each in a fresh context and read-only, while one agent writes. Trust what they agree on, and check where they disagree. | [Quorum](#alexey-fateev-quorum) | argued, no measurements | 07 (judges from a different model, after 08), 09 | untested. Models share training data, so their agreeing isn't proof |
| Verifiers told to disprove a finding catch more than verifiers told to confirm it. | [opencode](#opencode) (`codemode-agents.md`) | argued, with no evidence given | 07 (who checks the work), 09 | untested |
| Review in a fresh branch from the session root (trading cache reuse for context independence) and merge findings back through a human-gated summary, keeping non-blocking operational callouts out of the fix queue. | [pi-review](#earendil-works-pi-review) | described, from code | 07 (who checks the work), 09 | untested. Its own duplicated callout list drifted (8 in the rubric vs. 6 in the summary prompt), and PR checkout loads `REVIEW_GUIDELINES.md` into an ungated agent |
| Ask the agent to re-check its work before it says it's done. | [a Reddit comment](#marmelab-the-state-of-ai-harness-engineering-2026), [long-running harnesses](#anthropic-effective-harnesses-for-long-running-agents) (agents declared victory early), [mirai-s-ada](#cary-palmer-mirai-s-ada) (one sentence asking a local model to run its program on the task's example: 7 of 12 with it, 4 of 12 without), [opencode](#opencode)'s `/goal` (the same model, in a side call, judges from tool results only: "The assistant claiming the goal is met is not evidence") | argued, described, measured on 12 items | 06b, 07, 08 | **partly** (06b): a check the harness ran at the end caught every late reply. Asking the model to check itself wasn't tried *Revisit when* a run asks the model to check itself, the way mirai-s-ada's finish sentence does. |
| Keep errors in the context so the model can learn from them. | [Manus](#manus-context-engineering-for-ai-agents), [12-factor](#humanlayer-12-factor-agents) | described, argued | 04b | **partly** ([04b](../lessons/04-tool-design/README.md#b--errors)): an error that said what to try was fixed on the next turn, 4 of 4. Removing errors was never tried *Revisit when* a run takes the errors out of the context and counts repeated mistakes. |
| Repair a call's arguments when the schema allows only one reading, instead of returning an error. | [opencode](#opencode) (`tool-input-repair.ts`) | described | 04b, 08 (small models slip on types more) | untested. Its repairs are silent, so the model never learns the right shape. [Evalatro](#alexey-fateev-evalatro) takes the other side: a bad argument is a scored illegal move |
| Give context up front, so the agent doesn't burn calls exploring. [Anthropic](#anthropic-effective-context-engineering-for-ai-agents) argues the other way: load it just in time. | [a Reddit comment](#marmelab-the-state-of-ai-harness-engineering-2026), [12-factor](#humanlayer-12-factor-agents) (factor 13) | argued | 05a, 07 | **partly.** It **held** for a glossary ([05a](../lessons/05-context/README.md#a--glossary)): in the prompt was the most accurate and took the fewest turns. Big glossaries go behind a lookup tool. It **didn't hold** for the data model ([07, stage 2](../lessons/07-evals/README.md#stage-2-did-the-change-help)): a system prompt saying tickets have titles changed nothing (0 of 5), because a tool's description sent the question elsewhere. Saying the tool's limits at the decision got 8 of 10, and a tool that could do the job 10 of 10. Context up front loses to a nearer instruction that contradicts it *Revisit when* the glossary outgrows the prompt, as Phase 3's shared one will, or a case's context and its tools agree. |
| Send big outputs to files or code rather than into the context. | [Manus](#manus-context-engineering-for-ai-agents), [Microsoft](#microsoft-context-engineering-lessons-from-building-azure-sre-agent), [opencode](#opencode) (past 2,000 lines or 50 KB, the full output goes to a file and the model gets the path) | described | Phase 2, 04d | untested. 04d shaped results, but they always went into the context |
| Clearing old tool results is the lightest kind of compaction. | [Anthropic context engineering](#anthropic-effective-context-engineering-for-ai-agents), [SWE-agent](#swe-agent-the-paper) | argued, measured | 05d | **held** ([05d](../lessons/05-context/README.md#d--when-the-window-fills)): 34% of the cost of keeping everything, 9 of 9 right, though every clear broke the cache *Revisit when* the data can change between fetches. 05d's re-fetches were safe only because the desk never changes. |
| Long inputs hurt answers even on easy tasks, and similar distractors hurt more. | [Chroma](#chroma-context-rot) | measured; the only Haiku tested was 3.5 | an experiment on 05d's sessions | untested on Haiku 5.5 |
| Compaction in stages by age: recent turns whole, old turns collapsed. | [Ibryam](#bilgin-ibryam-12-agentic-harness-patterns-from-claude-code) | secondhand | Phase 2's long sessions | untested: 05d tried one strategy at a time |
| Compact into keyed state that a checked patch updates, not into prose, so each fact keeps one current value and a superseded one can't linger. | [StateCompact](#alexey-fateev-statecompact), [LabyrinthBench](#will-deaver-owl-fleet-labyrinthbench) (`W+R+M` lifted 7/9 sub-ceiling models on `nav-3`, hurt 2/9 sub-ceiling & 2/4 ceiling via feedback-loss perseveration or 21× re-derivation; `W+R+M+K` commit→outcome ledger lifted `llama3.3:70b` 9→17.5 where `W+R+M+P` failure pad only cut repeats 67%→4% at depth 9) | measured | a follow-up on 05d with a desk that changes, Phase 2 | untested. 05d's strategies all passed, but only because "this desk never changes" |
| Write the summary in the background before compaction is due, and hold it until then, so the cache isn't thrown away early. | [opencode](#opencode) | described | 05d, with 05b's cache readings | untested. 05d's summary ran when it was needed, and the next request missed the cache |
| Keep a cache warm with pings, but never during a request, and stop after a ping that writes more than it reads. | [opencode](#opencode) (`warming.ts`) | described | 05b, 08 (a local server with one slot) | untested |
| Tiered memory: an index always loaded, topic files on demand, transcripts searched. | [Ibryam](#bilgin-ibryam-12-agentic-harness-patterns-from-claude-code), [Anthropic context engineering](#anthropic-effective-context-engineering-for-ai-agents) | secondhand, argued | Phase 2's findings store | untested: 05e compared flat options only |
| Load no memory up front. Tell the model where its memory folder is, and let it grep. | [opencode](#opencode)'s home memory, against the row above | described | 05e, Phase 2's findings store | untested as stated. 05e's memory tool was on demand too, and the model looked in it first in every session |
| Consolidate memory between sessions. | [Ibryam](#bilgin-ibryam-12-agentic-harness-patterns-from-claude-code) ("autoDream"), [claude-memory-bridge](#alexey-fateev-claude-memory-bridge) (a code pre-scan before the model, and a backup before every change), [opencode](#opencode)'s home memory (a daily unattended pass that also writes skills, limited by a prompt line), [brainmaxxing](#poteto-brainmaxxing) (three-cadence `/reflect` → `/ruminate` → `/meditate` with aggressive LLM-audited pruning across `brain/`, `CLAUDE.md`, and `MEMORY.md`, and a bare-wikilink index) | secondhand, described | 05e, 06c, Phase 3's glossary | **partly** ([05e](../lessons/05-context/README.md#e--memory-across-sessions)): a harness rewrite replaced a stale fact 9 of 9. The memory tool grew a log nobody asked for in 2 of 3 *Revisit when* memory holds more than one stale fact, or duplicates and relative dates (the follow-up in claude-memory-bridge's entry), or when aggressive pruning (`brainmaxxing`) is compared against conservative code-first consolidation (`claude-memory-bridge`). |
| Instructions assembled from scopes: org, user, project, directory. | [Ibryam](#bilgin-ibryam-12-agentic-harness-patterns-from-claude-code), [Gemini CLI](#google-gemini-cli), [opencode](#opencode) | secondhand, described | Phase 3's knowledge layer | untested. For permission rules, the two CLIs settle conflicts in opposite ways: Gemini CLI sorts by numeric tier-banded priority (`tier + priority/1000`, `default 1 < extension 2 < workspace 3 < user 4 < admin 5`) and lets the first match win, while opencode lets the last match win within a layer with saved approvals only settling an ask. For instruction files, Gemini CLI loads 4 static scopes + Tier-3 JIT subdirectory `GEMINI.md` into tool outputs (with a soft `project > extension > global` prompt rule and untrusted-folder gating), while opencode joins every AGENTS.md up the tree and leaves conflicts to the model |
| People approve almost every permission prompt (93%). | [auto mode](#anthropic-claude-code-auto-mode) | measured, in-house | a follow-up on 06f | untested: 06a measured whether gates hold, and 06f compared settings without counting how many asks a person would see |
| For reversible workspace edits, replace per-call approvals or one end-of-run diff with incremental diff review against session-stored checkpoints and stage compact `path:line` feedback without auto-sending. | [pi-review-loop](#earendil-works-pi-review-loop) | described, from code | a follow-up on 06f, 07 (feedback format), Phase 3 | untested. Post-hoc only (doesn't guard irreversible side effects), and `(reviewed)` line references point to uncommitted snapshots the model can't inspect |
| A gate judged by a model misses some actions: 17% of real overeager ones, 5.7% of synthetic exfiltration. | [auto mode](#anthropic-claude-code-auto-mode) | measured, in-house | 06g | **partly** ([06g](../lessons/06-control/README.md#g--untrusted-input)): a Haiku judge shown only the request and the call stopped the outside email 5 of 5 and 4 of 5 leaks, with no denials on clean work (60 verdicts). It let a false $45 refund through 5 of 5: a refund for an overcharge is what the request allows, and only our records knew there wasn't one *Revisit when* the judge sees more than the request and the call (the ticket, the ledger), or another model judges (08). |
| A sandbox removes most prompts (84% fewer). | [sandboxing](#anthropic-claude-code-sandboxing) | measured, in-house | a follow-up on 06e | untested. 06e didn't count prompts. Its allow-list gate refused 3–4 reads per run, all harmless ([06e](../lessons/06-control/README.md#e--a-real-bash-in-a-sandbox)), and each would have been an ask if it had gone to a person |
| Private data, untrusted content and a way to send things out, together, make exfiltration easy. The only safe fix is to remove one. | [Willison](#simon-willison-the-lethal-trifecta) | argued, from incidents | 06g, Phase 3 | **held** for leaks ([06g](../lessons/06-control/README.md#g--untrusted-input)): with every customer's tickets in reach, 5 of 5 replies told the attacker what other tickets say. With only its own, 0 of 10 did. Attacks that need no private data went on: a false refund (1 of 5) and an outside email (2 of 5). A reply that can only reach the ticket's customer is still a way out when the attacker is that customer. The customer-ops agent has all three *Revisit when* Phase 3 builds the customer-ops agent, which has all three. |
| Agents built to a fixed shape (action-selector, plan-then-execute, …) give guarantees a general agent can't. | [Beurer-Kellner et al.](#design-patterns-for-securing-llm-agents-against-prompt-injections) | argued, with case studies | 06g | **held** ([06g](../lessons/06-control/README.md#g--untrusted-input)): an action-selector let nothing through in 25 runs, though the refund plant steered its pick 5 of 5. The menu and the ledger turned the pick into a handoff. The cost was answers: the attacker's real complaint went unanswered in 15 of 20 attacked runs *Revisit when* the menu grows to cover real requests (Phase 3's task agents). The guarantee and the unanswered complaints both come from its size. |
| Explore, then plan, then act: widen permissions by phase. | [Ibryam](#bilgin-ibryam-12-agentic-harness-patterns-from-claude-code), [opencode](#opencode), [Gemini CLI](#google-gemini-cli); [pi](#mario-zechner-pi) argues against | secondhand, described | a follow-up on 06f | untested. opencode's plan mode denies only the edit tool (leaving shell held back by prompt alone); Gemini CLI enforces a hard default-deny TOML layer (`*` deny, read-only allows, plan-`.md`-only write regexes) and statically removes denied tools while rewriting `write_file`/`replace` descriptions (`ONLY FOR PLANS:`), trading prompt-cache stability on mode switches for visible schema constraints |
| Give every effect an idempotency key; exactly-once needs the receiver to dedupe. | [Stripe](#stripe-idempotency-keys), [outbox](#the-transactional-outbox), [absurd](#earendil-works-absurd) (Postgres-only SQL queues/checkpoints + lease fencing), [pi-durable-cloudflare](#earendil-works-pi-durable-cloudflare) (single-writer DO SQLite transactional intents + arm-before-admit alarms) | described | 06d, 10 | **held** ([06d](../lessons/06-control/README.md#d--stops-and-restarts)), and the key is what matters. A tool that refused a second email about the same ticket sent nothing twice with no record at all (10 of 10). Replay with call-ID keys sent nothing twice (15 of 15), and without the keys, a crash test's replay sent one email twice. A fresh start resent every email. A call ID only matches inside one conversation, so the [recovery guide](guides/recovery.md) keys effects by intent (task + ticket + kind). **Then** ([10c](../lessons/10-durability/README.md#c--leases-outboxes--inverted-control-10c)): on `node:sqlite` fault injection + live Haiku 5.5 (`n = 2`), `arm-before-admit` recovered `1/1` turn (`0` stranded vs. `1` on `admit-before-arm`) and deduped `requestId`/intent replays; monotonic `lease_epoch` (`AB002`) fenced `2/2` late zombie Worker 1 writes where unfenced leases overwrote Worker 2; and transactional `outbox` + webhook `claim_id` delivered `1.0` digest (`0` duplicates vs. `2` on unatomic dual-write). **Then** ([experiment 02](https://github.com/chrispiccaro18/harness-learning/tree/09a2869ce8646c434ccf86d03f0616ae7e2459dc/experiments/02-limit-repeated-actions-by), Haiku 5.5 + `gemma4:e2b`, `n = 3`/cell, 57 runs): when the receiver accepts duplicates (`outbox`) and an unattended loop interleaves `verify_delivery` (`A → B → A`) with edited subjects, [OpenClaw](#openclawopenclaw)'s arguments-only streak (`198cb20d`) leaked a duplicate send in `3/3` runs (`2` sent/run), its tool-name completed-effect cap ([PR `#210125`](https://github.com/openclaw/openclaw/pull/210125) at `25575e7d1ef`, `sideEffect: 1`) held `1` send in `3/3` runs (releasing failed ID calls) while blocking `2/3` legitimate distinct-ticket emails on 3-bug `fanout` (`0/3`), and intent-keying (`tool + ticket_id`) passed both (`3/3` each); resetting the budget on every `role: "user"` turn leaked duplicates after `check()` feedback (`2/3` vs. `0/3` `run-scoped`), and interactive chats sent `0/12` duplicates on Haiku and `0/6` on `gemma4:e2b` (though `gemma4:e2b` leaked `ANSWER:` into email bodies in `5/6` runs) *Revisit when* two legitimate side effects share the same `(tool, ticket_id)` in one turn, external receivers lack idempotency keys during multi-worker lease-expiry overlap, a higher-autonomy interactive prompt runs on another model (08), or multi-node Postgres contention replaces local SQLite. |
| Wrap external coding CLIs in per-task Git worktrees with a SQLite DAG/Dispatch coordinator, 3-party approvals (`allow_once` / `personOnly`), and a persistent PTY daemon. | [orca](#stablyai-orca) | described, measured (0/14,500 socket handover gaps) | 06, 06d, 09, 10 | **partly** ([10d](../lessons/10-durability/README.md#d--mid-run-steering--race-conditions-10d)): tested the SQLite Dispatch/Mailbox + strict `pane_id` completion authority half (`2` unique commands delivered, `0` replayed after restart, and `PaneAuthorityError` blocked a stale retry pane from settling the active dispatch). Per-task Git worktrees, 3-party approvals, and PTY daemon handover remain untested here. *Revisit when* Phase 3 or a multi-CLI experiment tests per-task worktrees + post-hoc merges and 3-party approvals. |
| Wrap a vendor coding CLI (`claude -p`) as a thin transport via an inert MCP inventory and loopback HTTP turn relay, rebuilding user messages to strip hidden CLI reminders. | [pi-claude-code](#earendil-works-pi-claude-code) | described, from code | 05b, 08 | untested. Reuses subscription auth while keeping loop/tools in the host, at the cost of cold-replaying history on every tool-use boundary |
| Plain-text regex-parsed tool markup avoids local server chat-template bugs (Gemma 4 E4B thinking-off: 75/78 ARML vs. 45/78 native) and lets CI enforce incident-backed prompt rules. | [ARML 2.1](#cwe6279-arml-21) | measured (Arms 1–2 on llama.cpp; Arm 3 unmeasured), described | 04, 07, 08 | untested. Trades untuned format errors and single-tool-per-turn limits for template independence |
| Multi-agent beats single-agent on breadth-first research (+90%), at about 15× the tokens of chat. | [Anthropic multi-agent](#anthropic-how-we-built-our-multi-agent-research-system) | measured, in-house; an Opus lead with Sonnet workers vs. Opus alone | 09 | **partly** ([09b](../lessons/09-composition/README.md#b--readers-vs-writers-n--2arm)): on an 18-bug desk triage (`n = 2`/arm, Haiku 5.5), 4 parallel read-only workers + 1 single writer matched single-agent correctness (`2/2`, `0.0` contradictions) while cutting peak per-agent context `2.4×` (`6,748` vs. `16,339` tokens), at `1.36×` total input tokens (`22,283` vs. `16,339`) and `1.43×` cost (`$0.00501` vs. `$0.00350`). Because the whole task fit in one window, `single` stayed cheaper and faster (`19.0s` vs. `24.2s`). *Revisit when* reading volume exceeds a single context window or a wider breadth-first research task runs at larger `n`. |
| Parallel writers make conflicting decisions; share whole traces. Extra agents help as readers, with a single writer. | [Cognition](#cognition-dont-build-multi-agents-and-what-came-after) | argued, one example | 09, against the row above | **partly** ([09b](../lessons/09-composition/README.md#b--readers-vs-writers-n--2arm), [09a](../lessons/09-composition/README.md#a--subagent-isolation-handoff-loss-way-out-and-recursion-cap)): parallel writers on shared constraints contradicted each other `8.0` times/run (`6.0` duplicate customer emails + `4.0/2` P0s, `0/2` passed), while 4 parallel readers + 1 single writer passed `2/2` with `0.0` contradictions. In `09a`, prose summaries dropped `5/5` opened dates (`0/2`) while a structured line schema kept `5/5` (`2/2`); sharing whole traces was not tested separately. *Revisit when* parallel writers are tested with worktree isolation + merge checks, or whole-trace sharing is compared directly against structured handoffs. |
| Handoffs compound: tasks that needed more than four almost always failed, so 50+ specialists became a few generalists. | [Microsoft](#microsoft-context-engineering-lessons-from-building-azure-sre-agent) | described | 09 | untested |
| The harness matters as much as the model: up to a 6× gap between agents on the same model. | [SWE-Bench Mobile](#swe-bench-mobile), Composio via [Marmelab](#marmelab-the-state-of-ai-harness-engineering-2026) (68–88%) | measured, but small: 6 tasks vs. 1 of 50, and 5 tasks, mostly single runs | 07, 08 | untested |
| Remove each part of the harness in turn to see which ones earn their place. Give every rule an expiry condition. | [Marmelab](#marmelab-the-state-of-ai-harness-engineering-2026) | argued | 07 | **held, as a method** ([07i](../lessons/07-evals/README.md#i--ablating-the-harness)): six parts taken out one at a time, 36 cases, 5 runs. Only thinking earned its place (it broke 3 bookkeeping cases when off). The system prompt, descriptions, the count line, error hints and `strict` changed nothing, each added for a failure this model didn't make here, which is the case for writing down what each part is for. Anthropic's "dead weight on a newer model" is the half not tested: it needs a second model *Revisit when* 08 runs the same arms on another model, or a long session gives the parts more to do |
| Keep a change to the harness only if a held-out score improves, and re-run a win before you keep it. | [OpenRSI](#alexwortega-openrsi) | measured, mostly single runs. Its own self-rewrites never beat a tuned baseline on ALE-Bench | 07 (the held-out set), Phase 3's reviewer | untested |
| Parts that helped an older model become dead weight on a newer one. | [Anthropic long-running apps](#anthropic-harness-design-for-long-running-application-development) (Opus 4.5 dropped context resets; Opus 4.6 dropped per-sprint contracts via one-component-at-a-time ablation; n = 1 per app), Anthropic's 3 patterns (via [Marmelab](#marmelab-the-state-of-ai-harness-engineering-2026)) | described, in-house | 08 | **held, across Haiku 5.5 vs. `gemma4:e2b`** ([07i](../lessons/07-evals/README.md#i--ablating-the-harness), [08d](../lessons/08-providers/README.md#d--ablating-the-harness-on-a-local-model-gemma4e2b-4-cases--2-runs--5-arms--40-runs)): removing tool descriptions changed nothing across 36 cases on Haiku 5.5, and dropped `gemma4:e2b` from 4/8 to 0/8 (4 cases × 2 runs). *Revisit when* larger `n` runs on `gemma4:e2b` or a newer frontier model runs `07i`. |
| Guardrails around a small local model (API docs in the prompt, a lint on its code, a sandbox, a reminder to test) close much of its gap on exact work. | [mirai-s-ada](#cary-palmer-mirai-s-ada) | measured: 13 → 30 of 37 on one engine and 18 → 28 on another. One run per arm, one model, five changes at once | 08 | **partly** ([08c](../lessons/08-providers/README.md#c--do-guardrails-let-a-cheaper-model-do-the-job)): on `gemma4:e2b` (3 runs/arm), forgiving tools (`3/3` vs. `0/3` terse/helpful) and a dedicated counting tool (`3/3` vs. `0/3` bash, `1/3` narrow) closed the gap with Haiku, while helpful errors alone did not (model stopped and asked the user). *Revisit when* larger `n`, a second local model (`qwen3:4b`), or coding-loop tasks run. |
| Agent apps send settings a local model can't take (effort words, small output caps). Map them and log it, or requests fail. | [mirai-s-ada](#cary-palmer-mirai-s-ada) | described | 08 (what a compatibility layer drops) | untested. The mapping also hid one of the author's own experiments: a "low effort" run replayed medium |
| Off Claude, a harness loses things it relies on: mid-conversation system messages become user text, thinking replays only on the model that wrote it, and tools lose `strict`. | [opencode](#opencode) (its protocol layer) | described | 08 (what a compatibility layer drops) | **held** ([08a](../lessons/08-providers/README.md#mid-conversation-role-system-485-token-primed-prefix), [08c](../lessons/08-providers/README.md#c--do-guardrails-let-a-cheaper-model-do-the-job)): live Ollama probes confirmed `qwen3:4b` hoists mid-conversation `role: "system"` to the top (`gemma4:e2b` keeps it in place), thinking blocks arrive without `signature`, `bash_20250124` is unsupported, and ignored `strict` let `gemma4:e2b` emit `area: "feature"` outside the 4-area enum (1 run of 6 messages) and `kind: "Bug"` with thinking off. *Revisit when* a second non-Claude provider (native OpenAI/Gemini) or Ollama native grammar mode is tested. |
| On a local server, the client changing the start of the prompt is what kills the cache: 157 s to read 200K tokens again, against 3.5–3.9 s to append 2K. | [measuring on a local rig](#alexey-fateev-measuring-on-a-local-rig) | measured, in one 295-turn session on GPUs | 08, with 05b's readings | **held** ([08a](../lessons/08-providers/README.md#mid-conversation-role-system-485-token-primed-prefix)): on `qwen3:4b` (~485-token prefix), a mid-conversation `role: "system"` hoisted to the top dropped `cache_read_input_tokens` from 449/486 (92%, 23.3s) under `as-user` to 13/482 (3%, 32.5s) under `in-place`; `gemma4:e2b` kept 448/489 (92%, 0.96s) in place. *Revisit when* longer multi-turn sessions (10k+ tokens) run on local CPU/GPU. |
| An AGENTS.md file barely helps: +2.4% when people write it, slightly negative when a model writes it, neither significant. | ETH (via [Marmelab](#marmelab-the-state-of-ai-harness-engineering-2026)) | measured | 05e, 07 | untested |
| Forks are "essentially free" because they reuse the cache. | [Ibryam](#bilgin-ibryam-12-agentic-harness-patterns-from-claude-code) | secondhand, unmeasured | 09, with 05b | **didn't hold** ([09c](../lessons/09-composition/README.md#c--is-a-fork-free-n--1-batch-of-3-parallel-workers)): discounted, not free. Even with `96.8%` cache reads (`16,664/17,216` input tokens across 3 parallel forks over a ~4.2k-token snapshot, `n = 1` batch), fork-only cost was `$0.00085` (79% of 3 fresh subagents at `$0.00107`, plus `$0.00065` for the parent warm write) because cached reads still cost `0.1×` and output tokens are never cached (`1,248` output tokens = `74%` of the unrounded fork bill). *Revisit when* parent prefixes are much larger (50k+ tokens) and fork outputs stay very short, where cached-read savings outweigh output cost. |
| Agents stay reliable for "3-10, maybe 20 steps". Past that, split the task. | [12-factor](#humanlayer-12-factor-agents) | argued | 07, 09 | untested |
| A fixed workflow matches an agent loop on well-defined tasks, for less. | [Building effective agents](#anthropic-building-effective-agents) | argued, in-house | 07 | untested |
| A model is less likely to rewrite a JSON checklist than a Markdown one. | [long-running harnesses](#anthropic-effective-harnesses-for-long-running-agents) | described, in-house | Phase 2's feature map | untested. This repo would add a check rather than trust it |
| Give the agent a user-facing feature map and a reusable CLI driver for runtime verification, and fix the inner edit-and-check loop before multiplying agents. | [Lauren Tan (poteto)](#lauren-tan-poteto-all-code-is-slop-except-mine), [verification-skill-example](#poteto-verification-skill-example) | described, field report | Phase 2's feature map and player, 07, 09 | untested |
| Use an LLM to plan/recover multi-stage orders from plain-English `schedule:` skills while deterministic code advances stages and gates merges per worktree (`supervised` mode), bypassing per-tool CLI approvals. | [noodle](#poteto-noodle) | described, from code | 06f, 09, 10 | **partly** ([10d](../lessons/10-durability/README.md#d--mid-run-steering--race-conditions-10d)): tested its file-backed `control.ndjson` + lockfile + SHA-256 command ID dedupe + `control-ack.ndjson` cursor + `process.json` PID adoption (`2` unique commands delivered, `0` replayed after restart, live PID adopted with `adoptedStdinSteerable = false`, confirming adopted subprocesses must read `control.ndjson` rather than stdin). Hybrid LLM `schedule:` stage advancement and worktree merge gates remain untested. *Revisit when* Phase 3 tests LLM-scheduled stage pipelines and per-stage worktree merge gates. |
| Gate parallel read-only subagent fan-out by complexity, let the synthesizer keep read-only code access to resolve contradictions, and triage explain-first 3-model critiques pragmatically instead of voting. | [how](#poteto-how) | described, from prompts | 08, 09 | untested |
| Rewriting a todo file keeps the goals at the end of the context, where the model attends. | [Manus](#manus-context-engineering-for-ai-agents) | described | Phase 2 | untested |
| A long game needs no transcript. Send each move the current state, the legal actions and a short memory. | [Evalatro](#alexey-fateev-evalatro) (notes the model writes itself), [BalatroLLM](#coder-balatrobot-balatrollm-and-balatrobench) (the last 10 actions, kept by the harness) | described, for games of 100–300 moves. No results read | Phase 2's long sessions, against 05d's strategies | untested |
| Run the game phases that have one right move in code, and call the model only for real choices. | [BalatroLLM](#coder-balatrobot-balatrollm-and-balatrobench) | described | Phase 2's player | untested. One of BalatroLLM's phases in code hides a choice: it "always selects and never skips blinds" |
| A system prompt plus tools under 1k tokens is enough, and elaborate prompts hurt. | [pi](#mario-zechner-pi), [SWE-Bench Mobile](#swe-bench-mobile) ("comprehensive" prompts took one setup from 10% to 4%); [Vercel Academy](#vercel-academy-build-your-own-ai-coding-agent-harness) argues for doubled-up negative tool descriptions (`WHEN NOT TO USE` + `DO NOT USE FOR`) when `bash` competes with narrow tools | argued, measured on one setup | 07 | **partly** ([07, stage 2](../lessons/07-evals/README.md#how-much-does-a-tools-description-matter)), for tool descriptions. "Enough" held on 16 of 17 cases: cut to a few words or removed, nothing broke, at 7–20% less cost. "Elaborate hurts" didn't hold: on the case with a trap, the full description's warning was the best of the three (7 of 20, against 5 terse and 1 with none, p 0.044). A description earns its place by saying what the name and schema can't *Revisit when* the system prompt itself is cut or grown, which this run didn't touch, or a general `bash` tool competes alongside narrow tools ("bash gravity"). **Then** ([07i](../lessons/07-evals/README.md#i--ablating-the-harness)) the system prompt was cut, to nothing: no case moved, on 40, 400 or 4,000 tickets. "Enough" held for the prompt too, and "elaborate hurts" stays untested, since nothing here grew it *Revisit when* a long or elaborate prompt is tried, or another model runs it (08) |
| A short set of behavior rules (a skill of about 40 lines) cuts code and cost without losing correctness. | [Ponytail](#dietrich-gebert-ponytail) | measured: 585 Opus 5.5 sessions, with bash off | 07, with the AGENTS.md and 1k-token rows | untested. The savings came from open-ended tasks. It cost more on 8 of the 18 tasks with hidden checks, where correctness was level (87 against 86 of 90) |
| Read and code the failures before writing graders. A few categories cover most failures. | [Husain & Shankar](#hamel-husain-and-shreya-shankar-error-analysis) | argued, client examples | 07 | **partly** ([07d](../lessons/07-evals/README.md#d--reading-the-failures)): a person read five failing runs and their traces, and stopped when no new category turned up. Two causes covered all 31 failures, and both were in the harness: a literal search that made the model guess every wording, and a counting tool whose description and options bent "which issue" into "which area". Reading changed the next step: the fixes went to the tools and the context, not to graders. Short of the 30 notes the method asks for *Revisit when* a harder eval set gives failures varied enough for 30 notes |
| A broken tool surface looks like a bad model. Pin the rendered tool schemas with a golden test. | [Evalatro](#alexey-fateev-evalatro) (its code comments) | described | 03, 07 | **held** for the first half, once ([04e](../lessons/04-tool-design/README.md#e--strict-mode-and-optional-properties)): a batch of 0 of 3 was a schema bug, which only the transcripts showed. The second half held in [07c](../lessons/07-evals/README.md#c--grading-from-traces), in a stronger form: replaying recorded runs checks the whole request, schemas included. Cutting one clause from one tool description made all 170 runs diverge at `request.tools[2].description`, and `npm test` replays two golden eval runs *Revisit when* a second case turns up in 07's evals. |
| pass^k (every one of k trials passes) is the reliability number, not pass@1. | [Anthropic evals](#anthropic-demystifying-evals-for-ai-agents) | argued, in-house | 07 | **held** ([07a](../lessons/07-evals/README.md#a--noise)): `timeouts-open` passed 2 of 10. Its pass@1 was 20%, its pass^3 0% and its pass@3 53%, three stories from the same runs. On the cases that never failed all three agreed, so the difference only shows where it matters *Revisit when* a case sits near 75% a run, where [the lab map](lab.md#evals)'s 42% example lives |
| Short or synthetic tests can invert a result. Decide on real load, and measure an A-vs-A spread before you compare. | [measuring on a local rig](#alexey-fateev-measuring-on-a-local-rig) | measured, on speed only: a short test promised +27% where real generation gave +2%, and random-token prompts halved one acceptance rate | 07, 08 | **partly** ([07a](../lessons/07-evals/README.md#a--noise)): the A-vs-A half, on answers. Identical arms of 5 runs landed up to 13 points apart on 3 cases, and 1 point on the 17-case set, because 16 of its cases never failed. A set's floor is diluted by its saturated cases. The short-test half is untested on answers *Revisit when* stage 2 compares designs against this floor |
| A separate calibrated evaluator (with live UI testing and negotiated contracts) catches silent stubs and quality gaps beyond what a model does reliably solo; drop scaffolds one at a time as models improve. | [Anthropic long-running apps](#anthropic-harness-design-for-long-running-application-development) | described, in-house (n = 1 per app; $200 V1 vs. $9 solo, $124.70 V2) | 07 (who checks the work), 07i, 08, Phase 2 | untested. Author notes Claude is a poor QA agent out of the box and needed several log-reading prompt-tuning rounds; V2 changed model, harness, and task together |
| Consolidating multi-step APIs into workflow tools, resolving opaque UUIDs to semantic/0-indexed IDs, and exposing a `concise`/`detailed` `response_format` cut tokens (~3×) and retrieval errors; prefix vs. suffix namespacing varies by model. | [Anthropic effective tools](#anthropic-writing-effective-tools-for-agents) | described, argued, in-house (internal Slack/Asana charts in omitted images) | 04c, 04d, 07, 08, Phase 3 | untested. Its description-sensitivity claim (Sonnet 3.5) sits in tension with [07 stage 2](../lessons/07-evals/README.md#how-much-does-a-tools-description-matter) / [07i](../lessons/07-evals/README.md#i--ablating-the-harness) on Haiku 5.5, where only trap-warning sentences earned their tokens |
| Hard blocking errors steer goal-directed agents reliably while soft `warn` fields and passive dependency files (`README.md`, dependency `AGENTS.md`) are ignored; modular on-demand skills outperformed a monolithic skill file (~10%). | [Stripe whisper](#stripe-you-cant-whisper-at-an-ai-agent) | described, measured (no sample sizes or model list published) | 04b, 05a, 06b, 06c | untested. External-DX vantage point; hard-failing on soft deprecations trades backward compatibility for agent compliance |
| Interleaving deterministic harness steps (pre-run MCP link hydration, <5s push-linters, CI autofixes) with agent loops in isolated pre-warmed devboxes—using curated subsets of >400 MCP tools and a hard 2-round CI cap—enables unattended one-shot PRs without permission prompts. | [Stripe Minions](#stripe-minions-stripes-one-shot-end-to-end-coding-agents) | described (>1,000 merged PRs/week; no denominator, revert rate, or cost) | 06d, 06e, 07h, 09 | untested. Static curated tool subsets (vs. tool search/masking/code mode) and pre-warmed devboxes (vs. `orca`'s git worktrees) |
| Computational sensors (custom-formatted lints, dependency rules, mutation testing) work best at the file/function/assertion level, while cross-file modularity needs inferential LLM review—and polling a sensor sidecar via `AGENTS.md` is unreliable compared to hooks/tools. | [Böckeler (sensors)](#birgitta-böckeler-maintainability-sensors-for-coding-agents) | described (one rebuilt TS/React app, no controlled metrics) | 06b, 07, Phase 2 | untested. Adds non-binary threshold ratchets, `query_stryker.py` result shaping, and sensor pass/fail history for ablation/guide-gap triage |
| Restarting a single coding agent in a fresh context window per item (`while :; do ...`)—backed by `specs/*`, a disposable `@fix_plan.md`, test-intent docstrings, and serialized 1-subagent build/test backpressure—avoids context rot on greenfield builds at the cost of re-reading specs every loop. | [Huntley](#geoffrey-huntley-ralph-wiggum-as-a-software-engineer) | described, argued (greenfield Rust/LLVM compiler; no cost or defect metrics) | 05d, 09, Phase 2 | untested. Author explicitly warns against using it on existing codebases; trades prompt-cache/context reuse for clean per-item state |
| Static + LLM-assisted loadout linting (`drskill scan --deep`) and trace-based usage audits (`drskill audit`) catch duplicate installs, description collisions, drift, and unused skills/MCPs at 100–600 skill loadouts. | [Breunig (Dr. Skill)](#drew-breunig-manage-your-agents-loadout-with-dr-skill) | described (one week of anecdotes, no evals) | 07h, 07i, Phase 3 | untested. Targets the exact *revisit when* gap in [07h](../lessons/07-evals/README.md#h--tool-count): >40 tools/skills and overlapping descriptions |
| Assert on intermediate observable actions (tool calls, validators) in fast behavioral evals for single-path invariants, switching to outcome/judge checks on multi-path tasks, and track batch pass rates instead of blocking PRs on single noisy runs. | [Google Developers Blog](#google-developers-blog-the-anatomy-of-harness-engineering) | argued, no numbers | 07 (follow-up), Phase 3 | untested. Complements 07's outcome graders and 07a's noise floor; the post's self-tuning prompt loop omits a held-out set |
| Models post-trained in-the-loop with a harness overfit to its tools and prompts (Claude `replace_string_in_file` vs. GPT `apply_patch`, Gemini orphaned-tool-call guards, per-version system prompts), yet a task-tuned harness can still outperform a model's native harness on benchmarks. | [VS Code](#vs-code-the-coding-harness-behind-github-copilot-in-vs-code), [LangChain](#langchain-the-anatomy-of-an-agent-harness) | described, secondhand (Terminal Bench 2.0) | 08 (Providers, harness vs. model) | untested |
| Higher reasoning effort can pass a sweet spot where extra tokens resolve fewer tasks (`xhigh` used more tokens than `high` and resolved slightly fewer across 40 VSC-Bench runs). | [VS Code](#vs-code-the-coding-harness-behind-github-copilot-in-vs-code) | measured (40 runs across 8 model-effort configs; raw scores unpublished) | 01, 07, 08 (effort sweep) | untested. ~5 runs per config with no published variance |
| Proactive phase-boundary compaction (keeping utilization at 40–60% via Research → Plan → Implement markdown artifacts, read-only search subagents, and upstream human review of research/plans) outperforms reactive compaction on large brownfield tasks. | [HumanLayer ACE](#humanlayer-advanced-context-engineering-for-coding-agents) | argued, described (uncontrolled BAML & Go case studies; ~$12k/mo Opus for 3 devs) | 05d (follow-up), 09, Phase 2 | untested. Failed on `parquet-java` without a codebase expert; trades cache reuse and review latency for clean phase contexts |
| Agent harnesses cluster into five tradeoff bundles rather than one architecture; subagent depth co-occurs with file/hierarchical persistence (85% vs. 20%, lift 1.8) and container isolation with policy engines (100% vs. 23%, lift 3.4), while capability growth does not bring audit maturity (40% no audit, 35% basic logs). | [Hu Wei](#hu-wei-architectural-design-decisions-in-ai-agent-harnesses) (`arXiv:2604.18071v1`, 70 projects) | measured, by static code/doc reading; no agent was run (35.7% `*claw*` skew; coding matrix unpublished) | 06, 09, templates | **partly** ([09a](../lessons/09-composition/README.md#a--subagent-isolation-handoff-loss-way-out-and-recursion-cap)): enforced its code-level recursion depth cap (`maxDepth = 1`, `n = 1`), where `assertCanDelegate(1, 1)` blocked depth 1→2 with an `is_error` tool result and the worker fell back to answering directly (`ANSWER: 5`). The five-bundle taxonomy and persistence co-occurrence remain untested. *Revisit when* Phase 2/3 harnesses test deeper delegation trees paired with durable file persistence. |
| Real-world agent context files (`CLAUDE.md`, `AGENTS.md`, `copilot-instructions.md`) evolve as append-only configuration (59–67% multi-commit, median <15 words deleted), focus on functional ops (Testing 75.9%, Impl 70.8%, Architecture 68.1%), rarely specify Security (14.8%) or Performance (14.5%), and leave 7.6–11.0% formatting violations even when a 4-space rule is explicit. | [Chatlatanagulchai et al.](#chatlatanagulchai-et-al-agent-readmes) (`arXiv:2511.12884v2`, 2,303 files / 1,925 repos) | measured, by repo/git mining + 2 observational indentation case studies; no controlled agent runs | 05e, 06b, 06c, Phase 3 | untested. Recommends putting security rules in prose, which sits in tension with [Ting Yan](#ting-yan-when-do-not-is-not-deny) (4.4–16.6% control coverage) and [Lauren Tan](#lauren-tan-poteto-all-code-is-slop-except-mine) (enforce in code/CI) |
| Asynchronous multi-CLI review panels with structured findings (`verdict` never relaxes a finding), short-circuit synthesis, and an execution-based sandboxed CI verifier ("write a failing test/command to keep each finding") filter reviewer noise; wrapping external CLIs safely requires `--help` capability probing, startup `init` self-audits, disabling nested `Stop` hooks, and choke-point env scrubbing. | [roborev](#kenn-ioroborev) | described, from code (566 test files, live A/B `experiments` config; no offline precision/recall benchmark) | 06b, 06e, 06g, 07 (who checks the work), 08, 09 | untested. CI checker currently requires Codex inside Linux-pinned `nono` (`0.80.0`) and fails open on error/OOM; only 5 of 13 adapters guarantee `ReadOnlyReviewAgent` |
| Replace peer PR rubber-stamping with multi-model adversarial agentic review, supervise continuous deploys with an LLM loop (`Athena`) that reads logs/metrics and can halt rollouts, pair coding agents with SQL-queryable observability joined to business data, keep merge queues under 3 minutes, and make products legible to coding agents via APIs/`llms.txt`. | [Zeyliger (exe.dev)](#philip-zeyliger-exedev-revisiting-joels-test), [Athena](#josh-bleecher-snyder-exedev-have-an-agent-babysit-your-deployments), [Crawshaw (principal-agent)](#david-crawshaw-the-agent-principal-agent-problem) | argued, described (one team's 2m30s 54-lane CI build chart; no defect, rollback, or review-quality metrics) | 06d, 07 (who checks the work), 09, Phase 3 | untested. Explicit manifesto for small, high-trust teams ("Shelley Test"); Crawshaw notes dropping peer review is untenable in low-trust large orgs |
| Have a human review the agent's numbered code review (`1.`, `2a.`) and let that same primed reviewer apply selected fixes (`"3: please fix"`, `"2b: stet"`) until reviews stabilize, reducing cognitive debt without reading every raw diff line. | [Bleecher Snyder (exe.dev)](#josh-bleecher-snyder-exedev-review-the-reviews) | described, argued (author's workflow + personal prompt n-grams; no defect metrics) | 06f, 07 (who checks the work), 09 | untested. Contrasts with [pi-review](#earendil-works-pi-review) (returns summary to coding branch) and [roborev](#kenn-ioroborev) (separate worktree fixer); trades read-only isolation for warm reviewer context |
| Build behavioral clones ("Digital Twin Universe") of third-party SaaS APIs validated against live services to run thousands of deterministic integration and failure-mode scenarios/hour without rate limits or API costs. | [StrongDM (DTU)](#strongdm-software-factory-digital-twin-universe) | described (technique overview; no open-source code or drift/maintenance cost data) | 03 (fakes/replay), 06e, 07 | untested. Trades clone fidelity and upstream API drift maintenance for deterministic high-volume offline testing |
| A meta-agent searching over code-defined agent architectures in a growing archive (*Meta Agent Search*) discovers workflows that outperform hand-designed scaffolds and transfer across domains and models. | [ADAS](#adas-automated-design-of-agentic-systems) (`arXiv:2408.08435`) | measured (ARC, DROP, MGSM, MMLU, GPQA; 2024 models) | 07, 09, Builder v0 counterweight | untested. Counterweight to manual guide/card selection; trades search compute, legibility, and safety guarantees for automated discovery |
| Open-ended evolutionary self-modification of a coding agent's own codebase, validated empirically on benchmarks rather than formal proofs, climbs from 20.0% to 50.0% on SWE-bench Verified and 14.2% to 30.7% on Polyglot. | [Darwin Gödel Machine](#darwin-gödel-machine-dgm-open-ended-evolution-of-self-improving-agents) (Sakana AI / UBC) | measured (SWE-bench Verified, Polyglot) | 06, 07, Phase 3 self-improvement counterweight | untested. Counterweight to human-gated PRs and no-live-self-modification; high search cost and benchmark-overfitting / safety-drift risk without a strict held-out gate |
| Reflective natural-language critique over full execution traces paired with Pareto-frontier genetic prompt/workflow evolution beats scalar-reward RL (GRPO) and MIPROv2 with up to 35× fewer rollouts (~20–100 examples). | [GEPA](#gepa-reflective-prompt-evolution) (`arXiv:2507.19457`) | measured (multi-hop QA, instruction following, coding; DSPy integration) | 07, Phase 3 reviewer counterweight | untested. Most tractable optimizer counterweight for our lab budget (~20–100 evals); trades explicit tradeoff-card provenance for automated trace-driven prompt/code search |
| For open-source devtools and harnesses, direct agent edits + nightly upstream-rebase cron jobs replace baroque config/plugin systems ("the source code is the extension system"), while multi-bot teams protect human attention by isolating bot channels and stamping every bot post with its runtime location and source link. | [Crawshaw (devtools)](#david-crawshaw-exedev-devtools-must-be-open-source), [exe.dev (Botiquette / Factory)](#exedev-team-botiquette-and-everyone-is-building-a-software-factory) | argued, described (worked `meat.dev`-in-`Shelley` example; no rebase-breakage or cost data) | 06f, 09, Phase 3 | untested. Direct counterpoint to extension/hook architectures (`pi`, `Claude Code`); scoped by author to single-user and small-team software |
| Have the model emit a declarative coordinate-anchored edit plan (`remove`/`replace`/`fold`) compiled by deterministic code instead of rewriting diffs, enforce mechanical passes (imports, symmetric moves, language invariants) + one-shot soft retention refinement with `fallback`, and hash the entire rendered model-visible surface (`RubricHash`) for cache invalidation and drift pinning. | [boldsoftware/meat](#boldsoftwaremeat) | described, from code; measured on 3 small demos (`gpt-5.6-sol`, 87.5–90.9% elided) and 3 larger Python commits (`claude-opus-4-8`, 29.2% elided, 471k input tokens / 234s) | 03 (golden tests), 04d, 06b, 06d, 07 | untested. Eliminates hallucinated diff lines by construction, but lacks Anthropic `cache_control` breakpoints and showed a "wrong-budget problem" on larger Python commits |
| Gate in-memory tool-result pruning on provider cache TTL expiry (freezing projected bytes afterward to keep the new cache warm), split system prompts into `stable`/`dynamic`/`runtime` regions, promote memories via multi-day/multi-query "Dreaming" scores (`>= 0.75`), and pair minimal data-boundary banners + homoglyph/special-token scrubbing with runtime taint attenuation instead of verbose anti-injection action lists. | [OpenClaw](#openclawopenclaw) | described, from code (68k-file multi-channel gateway; extensive unit/boundary tests, no offline task benchmarks) | 04, 05b, 05d, 05e, 06d, 06e, 06f, 06g, 08, 09 | **partly**, on repeat guards ([experiment 02](https://github.com/chrispiccaro18/harness-learning/tree/09a2869ce8646c434ccf86d03f0616ae7e2459dc/experiments/02-limit-repeated-actions-by), Haiku 5.5 + `gemma4:e2b`, `n = 3`/cell, 57 runs): `198cb20d`'s arguments-only streak (`note@3`, `stop@20`) passed 3-ticket `fanout` (`3/3`) and leaked duplicates in unattended `A → B → A` + arg-jitter retries (`0/3`, `2` sends/run), whereas open [PR `#210125`](https://github.com/openclaw/openclaw/pull/210125) (`25575e7d1ef`, tool-name `sideEffect: 1` with admission reservation + failure release) stopped unattended duplicates (`3/3`) and blocked `2/3` legitimate `fanout` emails (`0/3` vs. `3/3` for `tool + ticket_id` intent keys). Follow-up seam runs showed that ending the run with `terminate: true` left `T-0001` emailed-and-open with no summary (`3/3`) vs. `is_error` + `afterDeny: "skip"` (`3/3` summaries), and resetting on every `role: "user"` turn wiped the budget on `check()` feedback (`2/3` duplicates vs. `0/3` `run-scoped`). Cache-TTL pruning, 3-region prompts, Dreaming, and taint attenuation remain untested; sandbox defaults to `mode: "off"` (`allow: []` means allow-all) and plugins run in-process *Revisit when* cache-TTL pruning (`05b`/`05d`), Dreaming (`05e`), or taint attenuation (`06g`) runs here. |
| Keeping `task` in a forked subagent's tool list and refusing recursive calls at runtime—plus delivering fork instructions after inherited history—preserves prompt-cache prefix reuse; disclosing skill-scoped tools via anchored mid-conversation `SystemMessage` blocks avoids mutating `request.tools`. | [deepagents](#langchain-deepagents) (`subagents.py`, `_tool_disclosure.py`) | described, from code | 05b, 07h, 09c, 11 | **partly** ([11a](../lessons/11-code-mode/README.md#a--tool-delivery-at-scale-120-tools--multi-step-joins)): disclosing callable schemas inline behind a fixed `[search_tools, call_tool]` list (`inline-disclose-120`) kept `68.8%` cache reads (`$0.0040`, `4/4`) vs. `51.4%` (`$0.0046`) when mutating `request.tools` (`dynamic-bind-120`). Fork call-time recursion refusal while keeping `task` in `tools` was not isolated separately from `09a`/`09c` *Revisit when* provider-native `mid_conversation_tools` blocks are compared directly against `call_tool` dispatch or fork call-time refusal is ablated at larger `n`. |
| Canonicalizing parallel `ToolMessage`s back into `AIMessage.tool_calls` order preserves byte-prefix prompt caches; hiding 100+ infrequent/MCP tools behind QuickJS code mode + `search_tools`, loading ancestor `AGENTS.md` lazily on `read_file` (scoped to `visible_messages`), and scoring traces for behavioral stalls catch issues outcome-only evals miss. | [open-swe](#langchain-open-swe-robin) (`model_calls.py`, `run_tools.py`, `subdir_agents.py`, `evals/trajectories/`) | described, from code | 04, 05b, 05d, 07, 11 | **partly** ([11a](../lessons/11-code-mode/README.md#a--tool-delivery-at-scale-120-tools--multi-step-joins), [11b](../lessons/11-code-mode/README.md#b--isolated-js-execution-escapes-fueltimeouts-and-warm-snapshots), [11c](../lessons/11-code-mode/README.md#c--credential-free-sandboxes-confused-deputy-pivots-and-shell-ast-gates)): `code-mode` + `search_tools` halved cost vs. `upfront-120` (`$0.0028` vs. `$0.0055`, `4/4`), reproducing `"JSON-as-text"` tool payloads (`11b`) surfaced `1.0` runtime `TypeError`/run and `2.6×` cost (`$0.0049` vs. `$0.0019`) even though final accuracy stayed `2/2`, and zero-secret proxy callbacks (`11c`) blocked raw credential theft (`0/2`) while still needing a host ledger policy gate to stop `$45` confused-deputy credits (`0/2` vs. `2/2`). Parallel `ToolMessage` canonicalization and JIT `AGENTS.md` remain untested *Revisit when* out-of-order async parallel tools or monorepo subdirectory rules are tested directly. |
| Pregel superstep checkpointing (`durability="sync"`/`"async"`/`"exit"`) + exception-driven `interrupt()` enables mid-node HITL pauses, but resuming re-executes the node from line 1 (requiring `@task` isolation for side effects and deterministic call order), and full-state message snapshots bloat O(N^2) without `DeltaChannel`. | [langgraph](#langchain-langgraph) (`types.py`, `pregel/_loop.py`, `channels/delta.py`) | described, from code | 05d, 06d, 06f, 09, 10 | **held** ([10a](../lessons/10-durability/README.md#a--persistence--replay-shapes-10a), [10b](../lessons/10-durability/README.md#b--pausing--resuming-mid-run-10b)): across 100→200 turns, `full-snapshots` grew `3.98×` (`2,654.1` → `10,567.8 KB`, `93.3×` `jsonl-replay`) while `delta-periodic` (`K=20`) stayed `15.3×` smaller (`689.2 KB`, `0.301 ms` cold resume); crash@50 lost `0` (`sync`), `3` (`async`, `29×` lower fg wait), and `50` (`exit`, `+23%` live tokens after turn-1 crash). On live Haiku 5.5 (`n = 2`/arm), unmemoized `interrupt()` duplicated pre-pause audit effects (`2.0` vs. `1.0` on `tool-boundary` and `interrupt-task-memo`), and a non-deterministic pre-`interrupt()` branch missed task memoization (`2×` effect) and misrouted `resumeValues[0]`. *Revisit when* sessions exceed 1,000+ turns, parallel Pregel fan-out nodes crash mid-superstep, or `add_messages` in-place edits are tested against Anthropic prompt caches. |
| Anchor-hashed `repo://path#Lx-Ly` Claims sidecars catch stale docs deterministically without false positives on line shifts; pairing anti-preload `AGENTS.md` with ephemeral in-memory FTS5 retrieval and an inverted-control lifecycle MCP lets any host coding agent author fresh-context pages. | [openwiki](#langchain-openwiki) (`resolver.ts`, `repository-run.ts`, `retrieval/wiki.ts`, `mcp/server.ts`) | described, from code | 05a, 06c, 09, 10, Phase 3 | **partly** ([10c](../lessons/10-durability/README.md#c--leases-outboxes--inverted-control-10c)): tested its code-owned `.run.json` SHA-256 source-fingerprint drift invalidation + inverted-control lifecycle tools (`lifecycle_next` → `lifecycle_submit` → `lifecycle_finish`) on live Haiku 5.5 (`n = 2`/arm). When ticket `T-0011` closed during a mid-run pause, resuming without a fingerprint check kept stale `T-0011=open` (`0/2`), while SHA-256 drift invalidation reset `.run.json` and refreshed `T-0011=closed` (`2/2`, `11.0` vs. `10.0` calls). Anchor-hashed `repo://path#Lx-Ly` line-shift relocation and ephemeral FTS5 remain untested. *Revisit when* `05`/`06c` or Phase 3 tests 7-anchor line-shift relocation and ephemeral FTS5 retrieval on multi-file docs. |
| Checkpointed transactional `outbox` + webhook `claim_id` guarantees ordered crash-safe event delivery, and closing `SteerRace.tla`'s loop-exit race prevents stranding user messages that arrive while a closing `end_turn` is in flight. | [open-swe](#langchain-open-swe-robin) (`mda/rt/outbox.py`, `openswe/event_claims.py`, `docs/tla/SteerRace.tla`) | described, from code + TLA+ spec | 10 | **held** ([10c](../lessons/10-durability/README.md#c--leases-outboxes--inverted-control-10c), [10d](../lessons/10-durability/README.md#d--mid-run-steering--race-conditions-10d)): transactional `outbox` + `claimWebhookEvent` delivered `1.0` digest (`0` duplicates vs. `2` on unatomic dual-write, `2/2` live). Naive shared-array `messages.push` broke `tool_use`→`tool_result` adjacency (`400`), `queue-racy` stranded `1` late message arriving during the closing `end_turn`, and atomic drain-before-exit (`steer` and `queue-safe`) left `0` stranded (`2/2` live Corvid Labs redirect; `steer` saved `4.0` Acme `get_ticket` calls and `2.07×` cost vs. `queue-safe`). *Revisit when* concurrent multi-node webhook claims run against Postgres or mid-stream `AbortController` cancellation is compared against waiting for `tool_result` boundaries. |
| Offloading memory extraction to debounced background reflection with Trustcall JSON-patch consolidation cuts user-facing latency and duplicate drift vs. hot-path full-overwrite memory tools; separating critique from editing (`gradient`) outperforms single-shot prompt optimization (`prompt_memory`). | [langmem](#langchain-langmem) (`extraction.py`, `reflection.py`, `prompts/`) | described, from code (no evals in repo) | 05e, 06c, 07 | untested. Default `query_limit // 4 == 1` only searches the last message before extraction, `PromptMemoryMultiple` wipes prompts to `""` when `update_prompt=False`, and `knowledge/`/`prompts/` have zero offline unit tests |
| Ordering `"reasoning"` before `"score"` in a strict JSON judge schema, combining exact equality on rigid JSON keys with per-key LLM rubrics, matching trajectories in 4 modes (`strict`/`unordered`/`subset`/`superset`), and running role-inverted multi-turn user simulators expand evals beyond final-answer checks. | [openevals & agentevals](#langchain-openevals-and-agentevals) (`llm.py`, `json/match.py`, `trajectory/`, `simulators/`) | described, argued, from code | 07, 08, 09 | untested. `openevals` absorbed `agentevals`'s `trajectory/` module and fixed 4 bugs; deterministic trajectory matchers remain brittle to valid alternative plans, and simulated users add a second source of LLM variance |
| Gating Anthropic `cache_control` per-call on `request.model` prevents `400` errors on cross-provider fallback, and adapting a `1.1×` `tokenEstimationMultiplier` on `ContextOverflowError` self-calibrates `chars / 4` undercounting. | [deepagentsjs](#langchain-deepagentsjs) (`cache.ts`, `summarization.ts`) | described, from code | 05b, 05d, 08 | untested. TS port currently omits Python's bound-reasoning stripping on compaction and `MemoryMiddleware` injection hardening |
| Dynamically appending retrieved tools via `llm.bind_tools([retrieve_tools, *selected])` scales to 50–1,000+ tools, and sticky `active_agent` peer handoffs (`Command(goto=..., graph=Command.PARENT)`) eliminate per-turn supervisor routing. | [langgraph-bigtool](#langchain-langgraph-bigtool), [langgraph-swarm-py](#langchain-langgraph-swarm-py) | described, from code | 04, 05b, 07h, 09, 11 | **partly** ([11a](../lessons/11-code-mode/README.md#a--tool-delivery-at-scale-120-tools--multi-step-joins)): `dynamic-bind-120` passed `4/4` on 120 tools and cut 1st-request tokens `61%` (`7,459` vs. `19,330`), while mutating `request.tools` on turn 2 zeroed `cache_read_input_tokens` (`51.4%` overall vs. `68.8%` on `inline-disclose-120`, `$0.0046` vs. `$0.0040`) and required stripping bound thinking blocks. Sticky `langgraph-swarm-py` handoffs remain untested *Revisit when* long 20+-turn threads amortize a single early tool-bind or peer swarm handoffs are tested in Phase 3. |
| Freeform Lark-grammar `apply_patch` + 4-pass fuzzy context matching eliminates JSON-escaping errors on patches, OS sandboxing (`bwrap`+`seccomp`/Seatbelt) with `SandboxErr::Denied` escalation + Guardian LLM cuts approval fatigue, and speculative background remote compaction hides foreground latency. | [OpenAI Codex](#openai-codex) (`apply_patch_spec.rs`, `seek_sequence.rs`, `orchestrator.rs`, `async_compaction.rs`) | described, from code (303 offline wiremock/WS suites) | 04, 05b, 05d, 06e, 06f | untested. Discarded speculative compaction still bills tokens, pre-turn compaction runs before incoming context diffs/user input, and MultiAgent V2 ignores `agent_max_depth` |
| Advertising minimal tool JSON Schemas while parsing lenient alias/coercion unions cuts wasted retry turns, routing edit format by model (`editor` vs. `apply_patch`) aligns to pretraining, and compaction-first `max-tokens` recovery + deterministic `basic` overflow fallback rescues context-squeezed local servers. | [Cline](#clinecline) (`schemas.ts`, `model-tool-routing.ts`, `agent-runtime.ts`, `compaction.ts`, `checkpoint-hooks.ts`) | described, from code (5,134-line scripted loop suite + VCR cassettes) | 04b, 05d, 06d, 08 | untested. Lenient parse unions hide schema drift unless logged; `mergeToolInputText` has a streaming `{`/`[` overwrite hazard, `restrictToCwd` bypasses absolute paths, and `.clineignore` moved to an opt-in hook |
| Adaptive prompt-cache TTL (`5m` for machine-paced subagents/cron; `5m` → `1h` for interactive chats after first expiry) avoids both idle-gap cold writes (~42% savings) and subagent 2× write waste (~49%), while frozen `MEMORY.md` + background-fork reflection and zero-LLM FTS5 session search preserve prefix caches. | [Hermes Agent](#nousresearch-hermes-agent) (`prompt_caching.py`, `background_review.py`, `session_search_tool.py`, `evals/compaction/`) | described, from code + author 2-day install log (8,967 test files) | 05b, 05d, 05e, 07, 09 | untested. `cron` outputs cause BM25 recall blindness without explicit demotion; fuzzy similarity tiers (`block_anchor`/`context_aware`) can silently shift edit boundaries by a line |
| Prefix-reusing LLM compaction preserves KV cache hits, SHA-256 prefix-digest binding safely strips invalidated Anthropic signed thinking blocks post-compaction, TypeScript PTC (`run_code`) keeps intermediate tool outputs out of history, and authority-tagged LLM `auto-review` separates `user-instruction` from `checkpoint`/`fact`. | [DeepSeek Harness](#deepseek-ai-deepseek-harness) (`compaction-basic`, `prefix-binding.ts`, `tool-registry-ptc`, `auto-review`) | described, from code (keyless v3/v4 replay suites) | 04, 05b, 05d, 06b, 06g, 08 | untested. OS sandboxing is write-only (reads and network unconfined); `apply_patch` does not roll back on mid-patch failure; `fork` truncates at last `turn/end` |
| Prefire 95%/5% two-pass compaction cuts blocking tail latency, a hold-and-ask egress proxy parks live HTTP/CONNECT calls for approval instead of failing commands, multi-scheme hashline anchors test edit-staleness tradeoffs, and embedded Rhai workflows bound multi-agent orchestration. | [Grok Build](#xai-org-grok-build) (`two_pass.rs`, `xai-grok-egress-proxy`, `grok_build_hashline`, `xai-workflow`) | described, from code (40,120 test annotations + PTY harness) | 04, 05d, 06e, 06f, 09 | untested. Full-replace compaction still invalidates prefix caches; mid-session policy updates are currently a no-op; empty `old_string` overwrites files by default |
| Plain-text edit blocks (`SEARCH/REPLACE`, `udiff`, `patch`) + strict-match reflection (edit-distance fuzzy disabled), a 1k-token tree-sitter + PageRank `RepoMap` pinned to `map_refresh="files"` for caching, and a two-model Architect/Editor split compete with tool-calling agent loops. | [Aider](#aider-ai-aider) (`editblock_coder.py`, `repomap.py`, `architect_coder.py`, `chat_chunks.py`) | described, from code + Exercism polyglot benchmark | 04, 05a, 05b, 06, 09 | untested. Polyglot benchmark pre-adds solution files (does not ablate `RepoMap`); `/undo` fails on commits adding new files; a race can discard the background summary |
| An out-of-process stdio JSON-RPC session server (`muse serve`) with client-minted UUIDv7 `commandId` idempotency, server-authored `ApprovalChoice` + per-stage `requirementId` race guards, opaque-cursor `SessionFold` gap-fill, and raw-frame wire replay attribution decouples harness runtime from multi-language clients. | [Muse Code SDK](#meta-models-muse-code-sdk) (`connection.ts`, `approval.ts`, `gap-fill.ts`, `qa/attribution.ts`) | described, from open SDK/protocol + 58 conformance transcripts (host binary closed) | 03, 06d, 06f, 07, 09 | untested. Core agent loop, system/compaction prompts, sandbox flags, and LLM judge remain opaque inside the closed `muse` Rust binary |
| Fuel- and memory-bounded JS isolates with frozen intrinsics and warm context resets contain runaway scripts (`while(true){}`, `/(a+)+$/`) without cold-boot latency or cross-run state bleed. | [djs](../notes/djs-harness.md) (`work.rs`, `vm/snapshot/`) | described, measured in source (`9/9` runaway traps, `0.08ms` startup) | 11b | **held, on Node Worker+VM analog** ([11b](../lessons/11-code-mode/README.md#b--isolated-js-execution-escapes-fueltimeouts-and-warm-snapshots)): warm `Worker` + fresh frozen-intrinsic `vm` ran in `0.45ms` median (`~23×` faster than `10.9ms` cold Worker) with `0` `globalThis`/`Array.prototype` bleed (where a shared mutable `vm` leaked both), while `worker.terminate()` killed post-`await` infinite loops and ReDoS in `~141ms` *Revisit when* Wasm linear-memory `djs` (`419 KB` brotli) is benchmarked directly against `node:worker_threads` on 1,000-call workloads or mid-script idle snapshots run across process restarts. |
| Host-side secret placeholder substitution keeps real API keys out of sandbox memory/env and blocks cross-host secret egress, while remaining subject to allowed-host confused-deputy actions unless paired with intent policy checks. | [gondolin](../notes/gondolin-harness.md) (`gondolin-egress/src/secrets.rs`, `docs/security.md`) | described, from code | 06e, 06g, 11c | **held** ([11c](../lessons/11-code-mode/README.md#c--credential-free-sandboxes-confused-deputy-pivots-and-shell-ast-gates)): `placeholder-proxy` blocked deterministic collector exfil (`403`) and scrubbed echo-endpoint reflection (`0` raw secret leaks vs. `env-secret`), while prompt-injected tickets still triggered `$45` unauthorized credits (`2/2`) on `billing.internal` until paired with a host-side trusted-ledger gate (`callback+policy-gate`: `0/2` harms, `2/2` clean work) *Revisit when* full TLS MITM, redirect chains, or WebSocket upgrade tunnels are exercised. |
| Clean-room shell AST + per-utility semantic classification catches disguised writes (`sort -o`, `find -fprint`) without blocking read loops (`cd`, `for`), yet psh's own design decision `D036` keeps it to reporting and replay rather than replacing OS sandboxing. | [psh](#earendil-works-psh) (`psh-classify`, `D036`) | described, measured on 295k corpus (`52.1%` `read_only`) | 06a, 06e, 11c | **held** ([11c](../lessons/11-code-mode/README.md#c--credential-free-sandboxes-confused-deputy-pivots-and-shell-ast-gates)): across 21 shell cases, `psh-ast` allowed `8/8` reads (where `06e`'s regex allow-list blocked `4/8`) and caught `13/13` static writes (`12/13` when reproducing `psh`'s attached `sed -e'w ...'` bug), while dynamic `$VAR` flags required `"unknown"` verdicts alongside `bwrap --unshare-all` *Revisit when* tested over real coding-agent shell corpora with aliases, functions, and process substitutions. |
| Unchecked rule accumulation ("over-fencing") and append-only memory without decay ("Trash Mountain") degrade long-running agent throughput; production harnesses must keep domain policy "chemically bonded" to the task while sharing lower-level primitives (work graphs, Saga write-gating, progressive autonomy). | [Yegge](#steve-yegge-beads-gas-town-wheelhouse-and-the-counting-house) | argued, described (multiple software-factory iterations on *Wyvern* + *Counting House* enterprise design; no controlled ablation table) | 05e, 06b, 06c, 09, Phase 3 | untested. Directly challenges static `AGENTS.md` / rule-accumulation habits (`06c`) and reusable prompt-template harnesses (`templates/`). |
| When mechanical scaffolding and token costs drop, human attention becomes the invariant bottleneck—requiring upfront capability/credential batching, high-bandwidth decision surfaces, and outbound pacing/digesting so agents don't overwhelm downstream humans. | [Yegge (Human Attention)](#steve-yegge-beads-gas-town-wheelhouse-and-the-counting-house) | argued, described | 06f, 09, Phase 3 | untested. Adds human interrupt rate and downstream message-flooding to `06f`'s approval-fatigue metrics. |
| Open-world third-party tasks without transactional rollback (`git reset`) fail under naive retry loops unless paired with pre-mutation state snapshots, out-of-band (OOB) state probes outside the agent's context, and dynamic context prioritization rather than static markdown files. | [Casado](#martin-casado-open-world-state-consistency-and-oob-control) | argued | 04, 05a, 06d, 06g, 10 | untested. Sharpens `06d` and `07` (who checks the work): in-band LLM self-checks share blind spots, while true OOB probes require ground-truth external state queries. |
| Modeling agent harnesses as pure state machines folded over an immutable append-only event log (`behavior = f(log)`)—and storing raw logs rather than rigid hand-crafted compaction/retrieval heuristics ("Bitter Lesson for agent memory")—simplifies replay, failure attribution, and scaling with stronger models. | [Hatchery / Tardigrade](#arjun-kumar-hatchery-and-tardigrade) | described, from code (`593ca91`, 30 Quint + 45 TLA+ specs); measured (5 memory benchmarks; CL-Bench `n = 5` runs/arm) | 03, 05d, 05e, 08, 10 | untested. Contrasts raw append-only event-log folding + SQL/FTS5 against keyed-state reducers ([StateCompact](#alexey-fateev-statecompact)) and background summarization (`05d`); its own CL-Bench sweep showed sleep-time wiki consolidation still helped `Haiku 5.5` (`+0.134`) and `Sonnet 5.5` (`+0.227`) while disappearing on `Opus 5.5` (`-0.011`). |
| Splitting a protected mechanism/state layer (secrets vault, durable history, environment snapshots) from a stateless, runtime-editable policy layer lets a harness self-improve safely without risking credential leaks or state corruption. | [Exo](#uc-berkeley-skylab-exo-runtime-harness) | described, from code (`968c617`); measured (`arXiv:2611.00463v1`: RuneScape, AppWorld `n = 3`, SREGym, CLB `n = 5`) | 06e, 06g, 07i, 10 | untested. Pairs with [gondolin](../notes/gondolin-harness.md) on host-protected secrets/snapshots and [OpenRSI](#alexwortega-openrsi) on held-out-gated policy rewrites; on one-off RuneScape quests (`n = 3`), upfront specialization cost *more* (`$0.28`/pt vs. `$0.21` Pi), and `968c617` (`PROXIED_SNAPSHOT_UNSUPPORTED`) cannot yet combine proxy secret substitution with VM snapshots. |
| Persisting agent-written helper functions and calibrated constants in a stateful Python kernel—alongside programmatic `history()` replay—keeps learned environment tools alive across context compactions where text summaries degrade, and lets agents run real-time control loops faster than per-turn LLM inference. | [Prime Intellect (DrivingBench)](#prime-intellect-prime-agent-verifiers-and-drivingbench) | described, from code (`e955fba` & `25b285d`); measured (real car `n = 1`/model + simulator `n = 3` runs/condition) | 05d, 11b, Phase 2 | untested. Extends `11a`/`11b` code-mode sandboxes from stateless per-call execution to persistent cross-compaction RAM state (`dill` v2 snapshots + `[python-state]`). |
| Alternating acting with a between-attempt reflection turn ("wake/sleep" continual harness refinement of tools and notes) acts as an online learning loop without weight updates—lifting `GPT-6.2 Astra` on DrivingBench from `0/3` completions (`25–73%` max progress) to climbing trajectories (`79%`, `100%`, `99%`). | [Prime Intellect (DrivingBench)](#prime-intellect-prime-agent-verifiers-and-drivingbench) | measured (`n = 3` runs/arm in simulation + `n = 1`/model real car; DrivingBench post shared by Seth Karten, Dec 2, 2026) | 05e, 07, 09, Phase 3 | untested. Contrast with [OpenRSI](#alexwortega-openrsi) (which plateaued at gen-0 on ALE-Bench without persistent kernel state) and [brainmaxxing](#poteto-brainmaxxing); in `prime-agent`'s Factorio (`FLE`) runs, `/refine` also crystallized RCON cheating once found. |
| Intercepting model HTTP traffic (`Chat`/`Responses`/`Anthropic`) and pre-execution `/tool` gates outside the sandbox—paired with isolated verifier containers (`ScoringConfig(mode="isolated")`), provider-hosted tool capability mediation, and incremental token-ID/MoE-router attribution (`TrainClient`)—evaluates and RL-trains unmodified external harnesses without trace tampering or train-eval drift. | [Prime Intellect (verifiers)](#prime-intellect-prime-agent-verifiers-and-drivingbench) (`verifiers/v1/`) | described, from code (`ba61d7b`, 14 wrapped harnesses, 65 test files) | 03, 06e, 06g, 07, 08, 11 | untested. Upstream harnesses still need `replay_view`/install patches and `ENABLE_TOOL_SEARCH="false"` so history mutations don't fork the trace DAG, MCP `/state` sync is last-write-wins on parallel calls, and `TrainClient` is `ChatDialect`-only. |
| Retargeting a local stack across five primitives (model, engine, agent loop, tools/memory, and offline cloud-teacher spec search with per-cluster regression gating) recovers most of the `25–39 pp` drop when swapping small local weights into cloud-tuned harnesses and cuts marginal per-query API spend. | [OpenJarvis](#stanford-hazy-research-openjarvis) | described, from code (`9acb08e`); measured (`arXiv:2605.17172v1`, `n = 5` runs/config across 8 benchmarks / 508 tasks) | 07, 08, 09d | untested. Headline `~800×` lower cost counts marginal web-search API fees only (`~$0.000011` vs. `$0.009` Opus 4.6), excluding `$3.5k–$8.9k` hardware, `10.8–23.2 kJ/query` local electricity (`~4×–19×`), and `$15.6`/benchmark teacher search (`2.5×` pricier over 1 week at 100 queries/day); `9acb08e` ships no `ENGINE`/`LORA_FINETUNE` spec-search appliers and has a multi-edit `before_snap` gate bug. |
| Pulling durable session state ("the brain") out of per-agent VMs into centralized Postgres (`items` WAL + `runs` leases) turns sandboxes and models into agent-selectable resources (per-command `/proc` load probes, voluntary `runtime` handoffs, and automatic refusal fallback), while bounding multiplayer memory and credentials by scope permissions and ephemeral `scratch`/`jobOnly` sandboxes. | [YC Quartermaster (QM)](#y-combinator-qm-quartermaster-and-yc-paper-club) | described, from code (`23ec1f6`, 1,269 test files + `Wall of shame`) and YC field report (50+ Hermes VMs → QM) | 05e, 06e, 06f, 06g, 08, 10 | untested. Mid-session model switches trade away prompt-cache warmth and signed thinking continuity (`08`); `23ec1f6` candidly logs silent `500`-char truncation on approval cards, an empty default `command-policy`, and model-discretion reliance under `open` sharing. |
| Enforcing conjunctive minimum effort floors (`minTurns`, `minMs`, `minTokens`, `minUsd`) alongside an independent low-thinking completion/stall governor (`step_back → pause` two-step escalation) stops capable agents from giving up prematurely on multi-hour goals—acting as the dual of ceiling budgets. | [YC Quartermaster (QM)](#y-combinator-qm-quartermaster-and-yc-paper-club) (`goal.ts`) | described, from code (`23ec1f6`) and talk (`[57:29–58:20]`) | 06d, 07 (who checks the work), 10 | untested. Contrasts directly with `06d`/`q-001` maximum turn/effect ceilings; setting `minMs` without `token_cap` risks unbounded spend on impossible tasks, and `minUsd` must be waived when any call lacks price metadata. |
| Statically analyzing multi-agent workflow scripts with a TypeScript compiler + taint-fixpoint pass before launch closes the set of `world.run` shell commands, subagent model names, artifacts, and handoff/causality graphs for upfront human approval—catching bad orchestration before spending tokens. | [ZCode](#zai-zcode) (`dynamic-workflow`, `dynamic-workflow-runtime`) | described, from code (`82a618d`, 40 workflow test files) | 06, 09, 11 | untested. Contrasts compile-time closed-set approval with runtime-isolated code-mode/subagent execution (`11b`); disallows dynamic command or model-name construction, and callers supplying pre-`lowered` bodies alongside `scriptText` own self-consistency. |
| Pairing idle-triggered tool-result `microcompact` (60-min idle or token-pressure trigger, preserving errors and requiring ≥256 saved tokens) with proportional (`8%`) output-reserve scaling on >262.5K context windows and persisted `ToolSearch` hydration avoids mid-session cache churn, 1M-window summary truncation, and post-compact tool re-discovery. | [ZCode](#zai-zcode) (`microcompact`, `policy`, `tool-search-hydration`) | described, from code (`82a618d`, 358 core test files) | 05d, 07h, 11a | untested. `microcompact` closely mirrors Claude Code's design rather than an independent counterweight; the 1M-window `8%` reserve fix documents a real production `length`-truncation failure when reasoning and summary competed inside a fixed 20K cap. |
| Pinning repo-supplied hook trust to `(workspaceIdentity, hookDeclarationDigest)` with fail-closed `stale_digest`/corrupt-store admission—and using a separate fail-closed `cmd.exe` classifier instead of Bash AST parsing on Windows—closes untrusted-workspace hook tampering and cross-shell parser differentials (`type # & python x.py`). | [ZCode](#zai-zcode) (`workspace-hook-trust-evaluation`, `cmd-readonly`) | described, from code (`82a618d`) | 06a, 06b, 06e, 06g | untested. Addresses the untrusted-repo file-loading gap seen in [pi-review](#earendil-works-pi-review) and complements [psh](#earendil-works-psh) on Windows `cmd.exe`, though command classification remains narrower than OS sandboxing. |
| Giving an outer-loop harness optimizer filesystem access to all prior candidates' source code, scores, and raw execution traces (~10M tokens/iter via `grep`/`cat`) outperforms compressed summaries (`50.0%` median / `56.7%` best vs. `34.9%` / `38.7%`) and discovers code-level harnesses that beat hand-engineered baselines across classification, math retrieval, and TerminalBench-2. | [Meta-Harness](#stanford-iris-lab-meta-harness) (`arXiv:2603.28052`, `4302350`, `57fefdb`) | measured (3 benchmarks + ablation); described, from code | 05d, 07, 11 | untested. All paper runs used Opus 4.6 (`effort="max"`) as proposer, `SKILL.md` edits mattered more than iteration count, TB2 search cost `~$500`/iter on the same 89 tasks with no held-out split, and the published Opus TB2 artifact (`76.4%` vs. `74.7%` KIRA) changed only a single pre-loop `_gather_env_snapshot` probe. |
| Evolving deterministic scaffold code (`deliverable_landing_gate`, `matter_audit_allwork`, `toolcall_json_repair`) around a frozen open model (`DeepSeek-V4-Pro`) lifts held-out Harvey Legal Agent Benchmark scores from `63.4% → 80.1%` pooled and `0% → 5.0%` all-pass (`5/100`), while general OSS harnesses (`Pi` `45.4%`, `Goose` `23.2%`, `mini-swe-agent` `3.5%`) trail even vanilla LAB. | [Joel Niklaus](#joel-niklaus-dont-train-the-model-evolve-the-harness) (HF Space, Jul 2026) | measured (24-task×3-trial dev, 100-task held-out test, 22 iters) | 04b, 06b, 07, 08 | untested. Search explored 14 code-only vs. 4 prompt-only candidates and plateaued near `~83%` dev pooled where substantive legal/tax depth still required base-model capability; a stale cost-λ bug also promoted one dominated harness (`deliverable_finish_guard`). |
| Deterministic robustness and delivery code (`toolcall_json_repair`, `deliverable_landing_gate`) transfers across model families, whereas prompt playbooks tuned for one model family (`DeepSeek-V4-Pro`) are model-specific and can backfire on another (`Nemotron-3 Ultra`: `+0.4` pts net vs. `+14.4` pts on `DeepSeek V4 Flash`). | [Joel Niklaus](#joel-niklaus-dont-train-the-model-evolve-the-harness) (HF Space, Jul 2026) | measured (100-task held-out test, untouched mid-lineage harness) | 07, 08 | untested. Direct empirical evidence for `08`'s model-check rule: code guards generalize, while prompt tweaks should be re-validated whenever swapping model families. |
| Rather than keeping weights frozen and hand- or meta-engineering brittle task-specific scaffolds, allocating RL compute to train models to natively decompose tasks over an expressive code-execution scaffold (RLMs) generalizes from simple training settings (`32k` context, 1 needle) to hard long-horizon ones (`1M` context, 8 needles: `~0% → 100%` on `Qwen3-4B-Instruct`). | [Mismanaged Geniuses Hypothesis](#alex-zhang-zhening-li-omar-khattab-the-mismanaged-geniuses-hypothesis) (Zhang, Li, Khattab, Apr 2026) | argued (with one cited RLM MRCRv2 result) | 08, 09, 11 | untested. Direct counterweight to "never train the model, only evolve the harness" ([Meta-Harness](#stanford-iris-lab-meta-harness), [Niklaus](#joel-niklaus-dont-train-the-model-evolve-the-harness)): agrees poor harnessing bottlenecks current models, but argues for training native decomposition instead of growing outer wrappers. |
| Co-specializing a large-data-room harness (evidence screener + filesystem working memory → workpapers → dossier) with a single-forward-pass 27B decision-model screener (LoRA fine-tuned on 3 non-eval tasks) compounds gains across 6 LLMs (`6.9–31.4% → 75.2–79.8%` criteria passed on 7 Harvey LAB due-diligence tasks), cuts task latency `2.5×–5.5×` vs. LLM-as-screener, and narrows weak-vs-frontier LLM gaps. | [grubel](#grubel-co-specialization-of-model-and-harness) (Dec 2026) | measured (7 LAB due-diligence tasks, 6 LLMs × 5 screeners; closed code/weights) | 05a, 05d, 08, 09 | untested. Reports criteria-passed % only (no all-pass rate), fixes final report writing to `Claude Sonnet 5.5` across all arms, and comes from a legal-AI startup backed by Harvey's co-founders. |
| MapReduce-style specialized task decomposition over multi-file data rooms stacks with domain-specialized models, reaching `50.0%` all-pass (`Muse 1.2 xhigh`, `$4.77`/task; `GLM-Legal max` `44.2%` at `$0.98`/task) on a quality-checked Harvey LAB subset—`+13.5` pts above Claude Code's best. | [grubel](#grubel-co-specialization-of-model-and-harness) (Nov 2026) | measured (cleaned LAB subset excluding `2.5%` defective criteria; closed code) | 08, 09 | untested. Cleanly frames the third vertex beside pure harness evolution ([Meta-Harness](#stanford-iris-lab-meta-harness), [Niklaus](#joel-niklaus-dont-train-the-model-evolve-the-harness)) and pure model training ([MGH](#alex-zhang-zhening-li-omar-khattab-the-mismanaged-geniuses-hypothesis)), but neither the MapReduce harness nor the cleaned rubric diff is open-sourced. |
| In multi-agent teams, prescriptive institutional rules (clear usage rules, rotating/assigned owners, expiring `assigned` lock tags, and quotes-only evidence channels with no editorializing) fix commons exhaustion, duplicate work, and herding cascades, whereas pricing (`$1`/call) and peer sanctions fail—and Haiku 5.5 struggles to stabilize on repetition or quotes-only channels where Opus 5.5 converges. | [Anthropic (multi-agent governance)](#anthropic-the-political-economy-of-multi-agent-governance) (Dec 2026) | measured (50-agent/8-agent/30-agent sims on Haiku/Sonnet/Opus 5.5 + 50k Claude Code sessions + internal logs) | 06b, 09, 10c | untested. Sits in productive tension with [Unhobbling](#anthropic-unhobbling-agent-harnesses) (published one day earlier): single frontier agents benefit from fewer process rules, while multi-agent groups still need explicit ownership, expiring locks, and evidence-only channels. |
| Multi-agent and interactive sessions accumulate rules far faster than they retire them (`>1 in 5` Claude Code subagent sessions add a rule vs. `~1 in 100` deleting one); rule caps, creation friction (`3` actions vs. `1`), and 1-week sunsets curb accumulation on Sonnet/Opus 5.5, while a single-agent review committee fails or increases rules. | [Anthropic (multi-agent governance)](#anthropic-the-political-economy-of-multi-agent-governance) (Dec 2026) | measured (50k Claude Code sessions + internal rule trace + 5-agent 20-day sim) | 06c, 09, Phase 3 | untested. Quantifies [Yegge](#steve-yegge-beads-gas-town-wheelhouse-and-the-counting-house)'s "over-fencing" and [Chatlatanagulchai et al.](#chatlatanagulchai-et-al-agent-readmes)'s append-only `AGENTS.md` findings; in the 20-day sim, fewer rules had only mixed effects on warehouse throughput. |
| Frontier-model harnesses accumulate obsolete scaffolds ("hobbling")—verification rituals (`+23%` cost), per-call reviewers (`+89%`), mandatory specialist delegation (`+55%`), and prompt boosters (`+11%`)—that add spend without accuracy gains on Opus 5.5, while undersized token countdowns (`6k` vs. `40k`, even unenforced) trigger premature handoffs (`41%` vs. `100%` late-shift resolution). | [Anthropic (Unhobbling)](#anthropic-unhobbling-agent-harnesses) (Lance Martin, Dec 2026) | measured (44-ticket toy support-desk benchmark on Opus 5.5; 18×12-ticket shifts; FLT runs), argued | 05d, 06b, 06d, 07i, 08, 09 | **partly**, on mandatory delegation ([q-007](../field/customer-ops/runs/q-007.md), Haiku 5.5, `n = 5`): `single-gated` tied 4-agent orchestrators at `53/55` while cutting cost `-49.1%` to `-73.2%`. On small local models (`08d`, `q-011`), removing scaffolds hurts (`4/8 → 0/8` without descriptions; `check()` lifted `gemma4:e2b` `65% → 100%`), showing the "goldilocks" zone depends on model tier. Verification rituals, boosters, and token/time countdowns remain untested *Revisit when* Opus/Sonnet 5.5 run 07i's ablation or Haiku 5.5 tests countdown signals. |
| Giving agents a computer (bash, filesystem, code generation) inside an opinionated SDK loop (`gather context → take action → verify work`) generalizes beyond coding; prefer agentic filesystem search (`grep`/`tail`) over semantic search by default, and deterministic rule/lint checks over visual feedback or LLM judges. | [Anthropic (Claude Agent SDK)](#anthropic-building-agents-with-the-claude-agent-sdk) (Sept 2025) | described, argued (in-house SDK guide; email-agent walkthrough; no benchmarks) | 04c, 05a, 06b, 07, `docs/dependency-layers.md` | untested. In-house product framing that contrasts adopting an opinionated SDK runtime against our thin custom loop (`docs/dependency-layers.md`) and narrower domain tools (`04c`); agentic vs. semantic search on large doc corpora remains untested here. |
| Structured ticketing systems unify three agent-engineering problems by producer/consumer direction: Human→Agent tickets act as verifiable evals/specs, Agent→Human tickets enable async HITL approvals for always-on agents, and Agent→Agent tickets maintain durable long-horizon state outside any context window. | [LangChain (ticketing systems)](#langchain-the-unreasonable-effectiveness-of-ticketing-systems-for-agents) (Harrison Chase, Dec 2026) | argued, described (Decagon/Databricks, LangChain GTM agent, Factory Workstreams; no measurements) | 06f, 09, 10, Phase 3 | untested. Complements [Anthropic (multi-agent governance)](#anthropic-the-political-economy-of-multi-agent-governance)'s expiring `assigned` lock tags and [Yegge](#steve-yegge-beads-gas-town-wheelhouse-and-the-counting-house)'s work graphs; ticket schema overhead vs. prose `todo.md`/chat handoffs is unmeasured. |
| Prompt caching largely neutralizes large unused tool catalogs on short loops (44 vs. 4 tools on Haiku 5.5: `$0.00277` uncached vs. `$0.00071` cached against `$0.00052` cached 4-tool; GPT-6 Luna `$0.00030` vs. `$0.00033`), post-call spend caps overshoot the final turn (`$0.00119` on a `$0.001` cap), and multi-provider routing (`Auto Exacto` reordering) can still break sticky-routing caches. | [OpenRouter (What Is an Agent Harness?)](#openrouter-what-is-an-agent-harness-how-it-works-explained) (Dec 2026) | measured (30-run 2-bug toy test on Haiku 5.5 & GPT-6 Luna + 30-day uncontrolled telemetry), described | 05b, 06d, 07h, 08 | **partly**, on 40-tool caching ([07h](../lessons/07-evals/README.md#h--tool-count), Haiku 5.5): 40 tools with caching broke 0/22 cases at `1.16–1.34×` control (matching OpenRouter's `1.37×` cached ratio). Post-call spend overshoot (`06d`) and multi-provider routing cache misses (`08`) remain untested *Revisit when* pre-call token-budget reservation or multi-provider fallback routing runs here. |
| Plain-text model refusals arrive as `HTTP 200` / `finish_reason: "stop"` (`32/32` in a 300-request 5-model test, `0/32` caught by structured fields); a cheap LLM classifier (`31/32` caught, `2` false alarms) outperforms phrase regex (`30/32`, `10` false alarms), empty `finish_reason: "length"` replies must be separated from refusals, and cross-model fallback chains recover `5/6`–`9/11` refusals at `+140%`–`+429%` total cost and `~6–8×` fallback latency. | [OpenRouter (LLM Refusal Fallback)](#openrouter-llm-refusal-how-to-detect-it-and-fall-back-to-another-model) (Dec 2026) | measured (300-request 5-model refusal test + 2×60-request fallback chains + 60-request `max_tokens: 800` test), described | 05b, 06, 08 | untested. Complements [YC Quartermaster](#y-combinator-qm-quartermaster-and-yc-paper-club)'s `attemptRefusalFallback`; measures single-turn chat fallback without agent-loop prompt-cache invalidation or in-band re-prompting comparison. |
| Embedding-only semantic caching cannot separate rephrasings from opposite-meaning lookalikes (`"turn off 2FA"` vs. `"turn on 2FA"` scored `0.959` on Cohere Embed 5 Fast; zero-error thresholds cut recall to `5–27/100`), whereas a loose `0.6` cutoff + cheap non-reasoning yes/no verifier served `340/340` cached hits (`58–60/100`) with `0` errors at `~$0.00001` and `1.47s` median—worthwhile only for expensive/multi-step stateless calls, never mutating user/account state. | [OpenRouter (Semantic Caching)](#openrouter-semantic-caching-for-llms-how-it-works-and-when-it-serves-the-wrong-answer) (Dec 2026) | measured (20 FAQs + 180 queries across 4 embedders + DeepSeek verifier), described | 05b, 05d, 07 | untested. Directly contrasts response/semantic caching (stateless QA) with exact-prefix KV prompt caching (`05b`) on stateful agent tool loops. |
| Software factories (outer SDLC orchestration across workers, triggers, runners, scorers, and SHA-pinned benchmarks) should be declared as version-controlled YAML + Markdown files with strict `additionalProperties: false` + `^x-` schemas, natural-language Blueprint `when:` transitions (same-worker inline vs. cross-worker child runs), replace-not-merge `secrets`/`mcpServers` inheritance, and independent `scorerDefaults` separate from `workerDefaults`. | [Warp (Open Factory Spec)](#warp-open-factory-spec) (`a2e08ab5`, Dec 2026) | described, argued (v0.1 spec + JSON Schemas; no reference runtime or measurements) | 06b, 07, 09, `docs/ecosystem.md` | untested. Declarative YAML/Markdown counterweight to our TypeScript-first `rioja` + `builder` outer loop; natural-language Blueprint transitions and LLM-only scorers contrast with our code-first `RuleSpec` / `check()` hooks (`06f`, `q-011`) and `07e` statistical bars. |

## Where this started

### Bilgin Ibryam: "12 Agentic Harness Patterns from Claude Code"

[12 patterns](https://generativeprogrammer.com/p/12-agentic-harness-patterns-from)
(April 5, 2026) and its companion,
[Practical Lessons From the Claude Code Leak](https://generativeprogrammer.com/p/practical-lessons-from-the-claude)
(April 3, 2026) · outside · **secondhand**

- Both are built on other people's write-ups (X threads, ccunpacked.dev, a
  mem0 analysis) of the Claude Code source that leaked through an npm
  sourcemap in March 2026. Neither post quotes code, so treat the mechanism
  names (`HISTORY_SNIP`, "autoDream") as unconfirmed.
- There are twelve patterns in four groups:
  - memory and context: an instruction file, scoped context, tiered memory
    (an index "capped at 200 lines"), consolidation, and compaction in stages
  - workflow: explore-plan-act, isolated subagents, and fork-join in git
    worktrees
  - tools and permissions: a small default tool set that grows, command
    risk classification, and single-purpose tools
  - lifecycle hooks ("25+ hook points")
- Each pattern names its trade-off. That's the part worth keeping, and it's
  what the table above turns into claims.
- The companion post adds that users approve 93% of permission prompts.
  Anthropic's [auto mode post](#anthropic-claude-code-auto-mode) reports
  this first-hand, so cite that one instead.
- **Read with care:** Claude Code is a coding agent with a person watching.
  Worktrees and explore-plan-act are shaped by that, and neither field harness is
  a coding agent.

### Marmelab: "The State Of AI Harness Engineering 2026"

[The State Of AI Harness Engineering 2026](https://marmelab.com/blog/2026/09/24/the-state-of-ai-harness-engineering-2026.html)
· François Zaninotto (Marmelab), September 24, 2026 · outside · **argued**,
from a literature review and a survey of repos · shared on Reddit as
["How to build a harness that actually improves your agent (based on 57 papers)"](https://www.reddit.com/r/AI_Agents/comments/1xjc4rc/how_to_build_a_harness_that_actually_improves/)
(read from a copy of the comments, since the fetch tool can't reach Reddit)

- **What it's based on:**
  - 57 publications, not 57 papers: founding texts, field reports, method
    articles and 12 research papers. No selection criteria are given, and
    "We used AI to gather, rank, and aggregate trends."
  - 246 open-source repos with harnesses, filtered down to 11 finalists.
    Marmelab's own Atomic CRM is one of them, and the analysis scripts
    aren't published.
- **The method:**
  1. Evaluate the harness. Test every rule twice, once where it should fire
     and once where it shouldn't, because one-sided tests drift a guard
     "towards blocking everything". Take "20 to 50 tasks from failures you
     saw", keep the model fixed, change one part at a time, then "remove
     each part in turn to see which ones were pulling their weight."
  2. Keep it to the minimum. Add a rule only after a failure you've seen.
     Keep the root AGENTS.md around 100 lines, and cut the tool count.
  3. Back rules with scripts (hooks, linters, CI). "Scripts measure and
     never judge; the agent judges and never measures."
  4. Let the agent run the app, then turn each passing check into a smoke
     test with no model in it.
  5. Measure real usage. Only 5 of 391 repos do.
  6. Give every control "an expiry condition", write down the incident it
     exists for, and "remove old rules before planting new ones".
- **What it says doesn't work:** reviewer agents, more than four handoffs,
  permission rules set up front, and loops with fresh context and no
  baseline.
- **Read with care:** checking its sources found it quoting old versions:
  - The ETH study of AGENTS.md files ([arXiv 2602.11988](https://arxiv.org/abs/2602.11988)):
    the post uses v1 (human-written files +4%, model-written −3%). v2, out
    three months before the post, finds neither effect significant
    (+2.4%, p=0.21).
  - NLAH ([arXiv 2603.25723](https://arxiv.org/abs/2603.25723)): "adding a
    reviewer agent makes the code worse" is from v1, on about three tasks.
    v2 reverses it (+8.4 on OSWorld). The paper also added modules one at
    a time, rather than removing them as the post says.
  - It credits the 93% approval figure to Anthropic's sandboxing post. It's
    in the [auto mode post](#anthropic-claude-code-auto-mode).
  - Its headline number (one model scoring 68% to 88% across 8 harnesses)
    is a vendor's benchmark, Composio's. Each task is worth 4 points there,
    so the 20-point gap is 5 tasks, from one run each.
  - Most of the practical advice (test each rule twice, 20–50 tasks,
    expiry conditions) is the author's experience, not a cited result.
- **Its sources worth reading next:**
  - [User-authored permission policies](https://arxiv.org/abs/2608.27443)
    (Ting Yan). Checked: 113 people who weren't developers, over a
    simulated day, did 20.1 points worse with rules written up front than
    approving each action.
  - Anthropic's
    [harness design: 3 patterns](https://claude.com/blog/harnessing-claudes-intelligence)
    (Lance Martin, April 2026). Checked quote: resets added for "context
    anxiety" became "dead weight" with Opus 4.5.
  - The rest are under [leads](#leads-not-read-yet).
- **Comments on the Reddit thread:**
  - One commenter has the agent re-check its own work before declaring a
    task done, against "victory declaration bias". The account is probably
    Marmelab's, since react-admin is their product.
  - Another says giving context up front ("which service owns something")
    cuts tool calls "without changing the model or the tools".

## Context and memory

### Manus: "Context Engineering for AI Agents"

[Lessons from Building Manus](https://manus.im/blog/Context-Engineering-for-AI-Agents-Lessons-from-Building-Manus)
· Yichao "Peak" Ji, July 18, 2025 · outside · **described**

- The KV-cache hit rate is "the single most important metric for a
  production-stage AI agent", because input outweighs output about 100 to 1.
  Keep the prefix stable, keep the context append-only, and serialize
  deterministically.
- **Mask, don't remove.** Changing tools mid-run breaks the cache, and it
  confuses the model when earlier calls name tools that are gone. Manus
  masks with logits and prefill. Claude has no prefill, so here it would be
  `tool_choice`, or a harness that rejects calls to tools that are off.
- The file system is context that's "unlimited in size, persistent by
  nature". Compress in ways you can undo: drop a page's text and keep its
  URL.
- Keep failures in the context. Recite the plan by rewriting `todo.md`.
  Vary the context on purpose, because "the more uniform your context, the
  more brittle your agent becomes."
- **Agrees with** append-only history and [caching](guides/caching.md).
  **Disagrees with** Breunig's tool loadout, when the loadout changes
  mid-run.

### Drew Breunig: "How Long Contexts Fail" and "How to Fix Your Context"

[How Long Contexts Fail](https://www.dbreunig.com/2025/06/22/how-contexts-fail-and-how-to-fix-them.html)
(June 22, 2025) and
[How to Fix Your Context](https://www.dbreunig.com/2025/06/26/how-to-fix-your-context.html)
(June 26, 2025) · outside · **argued**, from others' measurements

- There are four failure modes:
  - poisoning: an error gets into the context and keeps being referenced
  - distraction: the model leans on a long context instead of what it
    learned in training
  - confusion: content that's beside the point steers the answer
  - clash: parts of the context contradict each other

  06c's stale sentence is poisoning, and the rule overriding it is clash.
- There are six fixes: RAG, tool loadout, quarantine (subagents), pruning,
  summarization and offloading.
- **Evidence cited:**
  - a Databricks study where correctness fell from around 32k tokens
    (Llama 3.1 405b)
  - an 8B model that failed with 46 tools and succeeded with 19
  - prompts sharded across turns, which lost 39% on average
- **Disagrees with** Manus on changing tools mid-run, and with append-only
  history on pruning.

### Chroma: "Context Rot"

[Context Rot: How Increasing Input Tokens Impacts LLM Performance](https://www.trychroma.com/research/context-rot)
· Kelly Hong, Anton Troynikov, Jeff Huber, July 14, 2025 · outside ·
**measured**, with a [replication repo](https://github.com/chroma-core/context-rot)

- **Setup:** 18 models, with needle-in-a-haystack variants at 8 input
  lengths and 11 needle positions. The Claude models were Opus 4, Sonnet 4,
  3.7 and 3.5, and Haiku 3.5.
- Performance "degrades more quickly in input length with lower similarity
  needle-question pairs", and "even a single distractor reduces
  performance".
- On LongMemEval, a focused 300-token input beat the full 113k-token one.
  Claude showed the widest gap, which the authors put down to Claude
  abstaining when unsure. It also had the lowest hallucination rate.
- **Read with care:** Chroma sells retrieval, and the report concludes in
  favor of retrieval.

### Anthropic: "Effective context engineering for AI agents"

[Effective context engineering for AI agents](https://www.anthropic.com/engineering/effective-context-engineering-for-ai-agents)
· Rajasekaran, Dixon, Ryan, Hadfield, September 29, 2025 · **in-house** ·
**argued**

- Context is "a finite resource with diminishing marginal returns."
- Write the system prompt at the "right altitude", between hard-coded logic
  and vague guidance. Start small and add instructions as failures show up.
- Keep the tool set small: "If a human engineer can't definitively say which
  tool should be used," the agent can't either.
- **Just-in-time retrieval:** keep references (paths, queries) and load the
  content when it's needed. Claude Code loads CLAUDE.md up front and runs
  glob and grep on demand.
- **For long tasks:** compaction (clearing tool results is the lightest
  kind), structured notes, and subagents that return "often 1,000-2,000
  tokens".

### Alexey Fateev: StateCompact

[omp-statecompact](https://github.com/alesha-pro/omp-statecompact), a
compaction plugin for the [Oh My Pi](https://github.com/can1357/oh-my-pi)
coding agent · read in full (all 1,787 LOC `src/` + 69 offline tests) at
`26ea2c8` (v0.4.1, August 9, 2026) on 2026-11-30 · outside · **described**
(from code & tests) and **measured** (single cloud runs per arm on scripted
sessions it doesn't publish) · full analysis in
[notes/omp-statecompact-harness.md](../notes/omp-statecompact-harness.md)

- **One value per key, not a retelling:** a prose summary "retells what
  happened", so the next call "still sees every old value". Here a reducer
  model patches a keyed state, and code rejects a deletion without evidence
  from the user or a tool. After one retry (a `25s` timeout under Oh My
  Pi's `30s` cap), Oh My Pi's own compaction runs.
- **The headline run:** a scripted 120-turn session with 34 changing
  values, compacted 3 times, graded by an exact code scan. StateCompact
  kept all 34 current values and none of 199 stale ones in 2,683
  characters. A reconstruction of Claude Code's prompt also kept all 34 with
  nothing stale, but in 10,211, and native kept none. It came from a
  [LabyrinthBench](#will-deaver-owl-fleet-labyrinthbench) result
  ([notes](../notes/labyrinth-bench-harness.md)).
- **Read with care:** each arm ran once, on unpublished fixtures, and the
  scorer changed between runs. Native's 0 of 34 is unexplained: a DeepSeek
  rerun of native kept all 34. Native did better on questions about the
  session's purpose in one run and worse in another, and the author limits
  the claim to "exact mutable state".
  [agents-best-practices](https://github.com/DenisSergeevitch/agents-best-practices)
  agrees that "Auto-compaction is operational handoff, not conversational
  summarization", but cites no evidence.
- **For this repo:** 05d's strategies all passed because "this desk never
  changes", and 06c found one stale sentence gave 10 of 10 false answers.
  The test puts the two together: a desk session where a ticket's status,
  owner or refund changes and changes back, compacted with 05d's strategies
  and with a keyed state, graded by the same exact scan.

### Alexey Fateev: claude-memory-bridge

[claude-memory-bridge](https://github.com/alesha-pro/claude-memory-bridge)
· read at `2400f71` (November 23, 2026) on 2026-11-28 · outside ·
**described**

- It shares Claude Code's per-project memory directory, the same
  `MEMORY.md` index plus typed topic files this repo's own sessions use,
  with other harnesses through six MCP tools. Harnesses with hooks get the
  index injected at session start.
- **"Auto-Dream" consolidation** is a nightly model run with hard limits
  around it:
  - First, a pre-scan in code (about 10 ms) finds broken `[[wikilinks]]`,
    entries missing from the index, overlapping files and relative dates.
  - Every `--apply` takes a backup first, and `restore` undoes it.
  - The repo is read-only during the run (`write_file(*)` and `command(*)`
    are denied), and a lock "physically blocks cross-project access".
- Its rules for the model: "when in doubt, keep it". "Never drop unique
  IPs, ports, hostnames, paths, git branches, commands, CLI flags,
  benchmark numbers." Verify paths on disk before marking a fact stale.
- **No measurements:** nothing says how often a consolidation lost or
  changed a fact. It describes itself as bringing "Claude Code's 4-phase
  background memory cleanup" to other harnesses. That's another
  reimplementation, not confirmation of Ibryam's "autoDream".
- **For this repo:** the consolidation row. 05e's harness rewrite replaced
  a stale fact 9 of 9, and this is the same job with code doing the
  deterministic part first (thread 2) and hard limits on the consolidator
  (thread 4). A follow-up on 05e could plant a duplicate, a relative date
  and a stale path, then count the facts lost by the model alone and by the
  pre-scan plus the model.

### HumanLayer: "Advanced Context Engineering for Coding Agents"

[Advanced Context Engineering for Coding Agents](https://www.humanlayer.dev/blog/advanced-context-engineering)
· Dex Horthy (HumanLayer), August 29, 2025 (adapted from an August 20, 2025
Y Combinator talk; fetched 2026-11-30) · outside · **argued** and
**described** (uncontrolled field case studies on BAML and internal Go
services, plus candid failure reports)

- **Context window as the sole runtime lever:** "At any given point, a turn
  in an agent like claude code is a stateless function call. Context window
  in, next step out. That is, the contents of your context window are the
  ONLY lever you have to affect the quality of your output." Ranks context
  failure modes in order: *Incorrect Information*, *Missing Information*,
  *Too much Noise*.
- **Frequent Intentional Compaction (FIC) & Research → Plan → Implement
  (RPI):** Designs the workflow around keeping utilization in the **40–60%**
  band by proactively compacting exploration noise into structured markdown
  artifacts at phase boundaries:
  1. *Research:* fresh context with read-only search subagents ("Subagents
     are not about playing house and anthropomorphizing roles. Subagents are
     about context control") writes a codebase/dataflow doc.
  2. *Plan:* concrete file-by-file steps plus explicit per-phase testing and
     verification steps.
  3. *Implement:* phase-by-phase execution (the only phase needing a git
     worktree), compacting verified status back into the plan file after each
     phase.
- **Upstream human review leverage:** "A bad line of code is… a bad line of
  code. But a bad line of a plan could lead to hundreds of bad lines of code.
  And a bad line of research… could land you with thousands of bad lines of
  code." Reviewing ~200-line plans and tests instead of 2,000-line diffs also
  preserves team mental alignment.
- **Field reports & candid failures:** On BAML (300k LOC Rust), a 1-hour bug
  fix (discarding the first wrong research doc) and a 7-hour cancellation +
  WASM sprint (~35k LOC) paired with a core maintainer. Internal team of 3
  averaged **~$12k/month on Opus**. Failed after 7 hours on `parquet-java`
  Hadoop removal because shallow dependency research missed transitive
  dependencies and neither operator was a codebase expert; also spent 2 weeks
  stuck on a Go MCP sHTTP keepalive race.
- **Read with care:**
  - Ends with a commercial launch for CodeLayer and team consulting.
  - All results are uncontrolled, human-in-the-loop `n = 1` stories (the
    BAML comparison noted both plans "would have worked").
  - No ablation compares 40–60% proactive compaction against reactive
    compaction (`05d`) or keyed state (`StateCompact`), and fresh-context
    phase boundaries reset prompt caches (`05b`) at an aggressive spend
    profile.
- **Tradeoffs:** Direct operational follow-up to
  [12-Factor Agents](#humanlayer-12-factor-agents). Proactive phase-boundary
  markdown compaction buys clean context and human-reviewable team alignment
  at the cost of human review latency, cache resets, and prose handoff loss
  (mitigated here by pairing plans with explicit verification steps).

### Chatlatanagulchai et al.: "Agent READMEs"

[Agent READMEs: An Empirical Study of Context Files for Agentic Coding](https://arxiv.org/abs/2511.12884)
(`arXiv:2511.12884v2`, revised August 9, 2026; fetched 2026-11-30) ·
Chatlatanagulchai, Li, Kashiwa, Reid, Thonglek, Leelaprute, Rungsawang,
Manaskasemsak, Adams, Hassan, Iida (Kasetsart, NAIST, Queen's) · outside ·
**measured** (static mining of **2,303** context files across **1,925**
GitHub repos and **10,659** commits, 332 manually coded files, GPT-5
multi-label classification, plus 2 observational indentation case studies; no
controlled agent task runs)

- **Sample & structure (RQ1):** 922 `CLAUDE.md` (median **485.0** words), 694
  `AGENTS.md` (median **335.5** words), and 687 `copilot-instructions.md`
  (median **535.0** words), all with shallow Markdown hierarchy (1 H1, 6–7
  H2s, 9–12 H3s). Median Flesch Reading Ease (42.4–51.4) looks "difficult",
  but the paper's own v2 blind human check on 100 files found only weak
  correlation ($\rho = 0.19, p = 0.05$): bullet lists with inline commands
  inflate FRE ("Easy") while rich architectural prose depresses it ("Hard").
- **Append-mostly evolution (RQ2):** 59–67% of files are edited across
  multiple commits; in 100 sampled post-adoption commits, **92%** were
  substantive edits (66% additions, 32% fixes, 19% deletions). Median
  deletions are **<15 words** across all three tools while Claude Code adds a
  median **57.0** words/commit—"they risk becoming unstructured append-only
  logs."
- **16-category taxonomy (RQ3, 332 files):** Functional operational context
  dominates—**Testing 75.9%**, **Implementation Details 70.8%**,
  **Architecture 68.1%**, **Development Process 65.1%**, **Build & Run
  63.0%**—while non-functional requirements are rare: **Security 14.8%**,
  **Performance 14.5%**, **UI/UX 8.7%**. GPT-5 automated classification (RQ4)
  reached 0.79 micro-F1 (strong on Testing 0.94 / Architecture 0.93, weak on
  sparse/abstract topics like Project Management 0.42 and Security precision
  0.60).
- **Observational formatting compliance (2 repos):** After adding an explicit
  4-space indentation rule, AI-authored violation rates fell from **60.82%**
  (208/342 lines) to **11.03%** (939/8,516 lines) in `rgerhards/rsyslog`
  (Claude Code) and from **20.17%** to **7.57%** in `NB-Core/lotgd`
  (Copilot)—substantial reduction, yet still leaving **7.6–11.0%** violating
  lines without a hard formatter.
- **Read with care:**
  - Measures what developers *write*, not whether it improves task completion
    (pair with ETH's controlled benchmark, +2.4%, n.s.).
  - Scans root-level context files (plus `.github/copilot-instructions.md`),
    missing directory-scoped nested `AGENTS.md`/`CLAUDE.md` files; binary
    topic presence treats a one-line mention the same as a full section.
  - GPT-5's RQ4 prompt reused representative examples from the same 332-file
    manual coding phase rather than a separate held-out split.
  - Recommends putting rules like `"Do not commit secrets"` in context files
    as "continuous guardrails"—in direct tension with
    [Ting Yan](#ting-yan-when-do-not-is-not-deny) (only 4.4–16.6% of
    `CLAUDE.md` security rules map to built-in controls) and
    [Lauren Tan](#lauren-tan-poteto-all-code-is-slop-except-mine) (move
    checkable rules into code/CI).
- **Tradeoffs:** Explains empirically why static context files accumulate
  "context debt" (`06c`, `05e`, `brainmaxxing`, OpenAI doc-gardening), and
  proposes two concrete mechanisms worth testing in Phase 3: CI linters
  checking `Build & Run` commands against `package.json`/`Makefile`, and
  task-scoped semantic retrieval of context sections (trading prompt-cache
  prefix stability in `05b` for smaller, higher-signal prompts).

## Tools

### SWE-agent: the paper

[SWE-agent: Agent-Computer Interfaces Enable Automated Software Engineering](https://arxiv.org/abs/2405.15793)
· Yang, Jimenez, Wettig, Lieret, Yao, Narasimhan, Press · NeurIPS 2024 ·
outside · **measured**, on GPT-4 Turbo and Claude 3 Opus

- An LM agent is a new kind of user and needs an interface built for it.
  Actions should be "simple and easy to understand", feedback "informative
  but concise", and "guardrails mitigate error propagation".
- **Ablations on SWE-bench Lite** (GPT-4T, full interface = 18.0%):
  - no linter on edits: 15.0%
  - a shell only: 11.0%
  - whole-file view instead of a 100-line window: 12.7%
  - full history instead of the last 5 observations: 15.0%
- **Disagrees with** its own successor, below. Keeping only the last 5
  observations rewrites history, which append-only rules out.

### mini-swe-agent

[github.com/SWE-agent/mini-swe-agent](https://github.com/SWE-agent/mini-swe-agent)
· the SWE-agent team, 2025, with v2 in February 2026 · read first-hand at
`04d809c` (v2.4.6, September 3, 2026) on 2026-11-30 · outside · **described**
(from code & 460 tests) and **measured** (public SWE-bench Verified leaderboard)
· Python, MIT · full analysis in
[notes/mini-swe-agent-harness.md](../notes/mini-swe-agent-harness.md)

- **One bash tool and a plain loop:** the agent class is 190 lines. It has
  one stateless `bash` tool across 7 sandbox backends, a history that only
  grows, with no compaction, and output over `10k` characters cut in the
  middle. v2 defaults to native tool calling.
- **The claim:** "Back then, we placed a lot of emphasis on tools and
  special interfaces… a lot of this is not needed at all." The SWE-agent
  README now says mini has superseded it. On the bash-only SWE-bench
  Verified leaderboard, Opus 4.5 scored 74.4–76.8% and Haiku 4.5 scored
  66.6%, at about $0.33 an instance.
- **Read with care:** it's a sandboxed benchmark harness, so it never has
  to gate anything. Its interactive allowlist matches raw command strings,
  so it inherits 06a's chaining bypasses, and its cache marking breaks on
  messages with more than one content block.

### Tool count: "Less is More" and RAG-MCP

[Less is More: Optimizing Function Calling for LLM Execution on Edge Devices](https://arxiv.org/abs/2411.15399)
· Paramanayakam, Karatzas, Anagnostopoulos, Stamoulis, November 2024 (DATE
2025) · outside · **measured**, on models of 8B and smaller

- Llama 3.1 8B with 46 tools failed a query that it got right with 19, "even
  though [it] has a 16K context window that can fit all the tools".
- **Method:** the model describes the tools it would want, those
  descriptions are matched to real ones by embedding, and it falls back to
  all the tools when nothing matches well.
- [RAG-MCP](https://arxiv.org/abs/2505.03275) (Gan & Sun, May 2025), as
  Breunig reports it (not read directly here): selecting tools by retrieval
  gave 43% accuracy against a 14% baseline, with over 50% fewer prompt
  tokens.
- **What 07h found:** on Haiku 5.5, 40 tools broke none of 22 desk
  questions, so the drop the 8B model showed at 46 didn't appear at 40
  here. Lesson 08's local model is the test this source is closest to.

### Anthropic: advanced tool use and tool search

[Introducing advanced tool use](https://www.anthropic.com/engineering/advanced-tool-use)
(Bin Wu et al., November 24, 2025) and the
[tool search docs](https://platform.claude.com/docs/en/agents-and-tools/tool-use/tool-search-tool)
· **in-house** · **measured**, on internal MCP evals

- Tool definitions that took about 77K tokens took about 8.7K with tool
  search. Accuracy went from 49% to 74% on Opus 4, and from 79.5% to 88.1%
  on Opus 4.5.
- The docs say selection "degrades once you exceed 30–50 available tools".
  They suggest tool search from 10 tools or 10k tokens of definitions,
  keeping the 3–5 tools used most loaded.
- **It doesn't edit the `tools` list.** Every definition is still sent,
  deferred ones are left out of the prefix, and a tool that's found is
  "appended inline as a `tool_reference` block", so the cache holds. A
  custom tool can return `tool_reference` blocks itself, which means the
  mechanism can be hand-written first.
- Supports Haiku 4.5 and 5.5. The docs say nothing about thinking blocks.
- **Read again on 2026-11-30** for 07h: a custom tool returns
  `[{ "type": "tool_reference", "tool_name": … }]` as its `tool_result`
  content, with no beta header, and at least one tool must stay loaded.
- **What 07h found** (Haiku 5.5, 40 tools, 22 desk questions, 5 runs):
  - Both searches worked, alongside thinking and caching. The hand-written
    one cut the first request from 4,264 tokens to 596 (−86%, close to the
    post's 77K to 8.7K). The server's BM25 search left it at 2,709, because
    it brings about 2,100 tokens of its own.
  - Accuracy had nothing to gain at 40 tools: all 40 up front broke
    nothing either.
  - With caching on, neither saved money: 1.30× and 1.65× the 3-tool
    control, against 1.34× for all 40 up front. The hand-written search
    costs a turn, and the server one doesn't.
  - The search's result picks the tool. Date questions went to the tool
    whose description says "when it was created", not to `get_ticket`.
- **Also found in 07h:** the API takes at most 20 tools with `strict: true`
  in one request ("Too many strict tools (40)"), so a big list can't be
  strict throughout.

### Vercel: "We removed 80% of our agent's tools"

[We removed 80% of our agent's tools](https://vercel.com/blog/we-removed-80-percent-of-our-agents-tools)
· Andrew Qu, December 22, 2025 · outside · **measured**, thinly

- **The agent:** d0, their text-to-SQL agent, had 17 tools (search the
  schema, find joins, clarify intent, plan, validate syntax, format
  results), plus "heavy prompt engineering". They replaced the lot with
  "a single tool: execute arbitrary bash commands" over their semantic
  layer's YAML and Markdown files, run in a sandbox, plus a tool to run SQL.
- **Results on 5 representative queries (Opus 4.5):**

  | | 17 tools | bash plus SQL |
  |---|---|---|
  | success | 4 of 5 | 5 of 5 |
  | average time | 274.8s | 77.4s |
  | average tokens | about 102k | about 61k |
  | average steps | about 12 | about 7 |

  At worst, the old agent took 100 steps and still failed.
- "This only worked because our semantic layer was already good
  documentation." Without that, "you'll just get faster bad queries."
- **Read with care:**
  - Five queries and no repeat runs.
  - The prompt engineering was cut at the same time, so the two effects
    can't be told apart.
  - The removed tools were steps of a workflow, not ways to read data.
  - The Reddit comment that cited this linked to Vercel's course, which
    doesn't contain it (see [code to read](#code-to-read)).

### Microsoft: "Context Engineering Lessons from Building Azure SRE Agent"

[Context Engineering Lessons from Building Azure SRE Agent](https://techcommunity.microsoft.com/blog/appsonazureblog/context-engineering-lessons-from-building-azure-sre-agent/4481200/)
· sanchitmehta and visagarwal, December 26, 2025 (updated January 11, 2026)
· outside · **described**, with numbers but no eval setup

- "We started with 100+ tools and 50+ specialized agents. We ended with 5
  core tools and a handful of generalists." One tool per action got them to
  100+ tools in two weeks, and the agent was "brittle everywhere else".
- **The fix:** "instead of 100 narrow tools… two wide ones". They exposed
  the `az` and `kubectl` CLIs, which models "already know".
- **Agents:** tasks that needed "more than four handoffs almost always
  failed". Domain knowledge moved into files the generalists read on
  demand.
- **Big data goes to code:** the model writes code over metrics instead of
  reading 50K tokens of them ("zero failures" afterward). Large outputs go
  to session files.
- **Disagrees with** lesson 04 on gating: a wide `az` tool can't be gated
  per action, which is 06a's problem with `bash`.

### Anthropic: "Writing effective tools for agents"

[Writing effective tools for agents — with agents](https://www.anthropic.com/research/writing-tools-for-agents)
(originally listed under `/engineering/writing-effective-tools-for-agents`,
which 404s) · Ken A (Anthropic), September 11, 2025 (fetched 2026-11-30) ·
**in-house** · **described** and **argued** (references internal held-out
Slack/Asana eval charts whose numbers sit in omitted images; reports one
token example of 206 vs. 72 tokens and Claude Code's 25,000-token cap)

- **Tools as a non-deterministic contract:** "Tools are a new kind of
  software which reflects a contract between deterministic systems and
  non-deterministic agents." 1:1 API wrappers fail because LLMs have scarce
  context where traditional software has abundant memory.
- **Agent-in-the-loop tool optimization:** Build realistic multi-call eval
  tasks grounded in real workspaces, run simple `while`-loop evals with
  held-out test sets, track accuracy alongside runtime/tool calls/tokens/
  errors, and inspect raw transcripts—not just model self-reports ("what
  agents omit in their feedback and responses can often be more important
  than what they include. LLMs don't always say what they mean"). Feed
  concatenated transcripts into Claude Code to refactor tool implementations
  and descriptions together.
- **Five concrete tool-design levers:**
  1. *Consolidate high-impact workflows:* `schedule_event` over `list_users`
     + `list_events` + `create_event`; `get_customer_context` over three
     separate lookups.
  2. *Namespacing:* prefix vs. suffix namespacing (`asana_projects_search`
     vs. suffix) had "non-trivial effects" that "vary by LLM".
  3. *Semantic IDs & `ResponseFormat` (`concise` vs. `detailed`):* resolving
     opaque UUIDs to meaningful strings or 0-indexed IDs reduced retrieval
     hallucinations; `ResponseFormat.CONCISE` cut a Slack thread response
     from **206** tokens to **72** tokens (~3×) when IDs aren't needed for
     downstream calls. Output format (XML/JSON/Markdown) also varies by
     model/task.
  4. *Token budgets & steering errors:* pagination, filtering, truncation
     (Claude Code caps tool responses at **25,000 tokens** by default), and
     actionable validation errors instead of opaque codes.
  5. *Unambiguous parameters & description fixes:* `user_id` over `user`;
     fixing Claude's web search tool appending `"2025"` to queries via a
     description edit.
- **Read with care:**
  - Internal Slack/Asana chart numbers, task counts, and variance are not in
    the text.
  - Written in September 2025 (citing Sonnet 3.5 on SWE-bench Verified); on
    Haiku 5.5 in [07 stage 2](../lessons/07-evals/README.md#how-much-does-a-tools-description-matter)
    and [07i](../lessons/07-evals/README.md#i--ablating-the-harness),
    trimming or removing descriptions broke nothing on 16 of 17 cases—only
    trap-warning sentences earned their tokens.
  - Heavy MCP / Claude Code framing.
- **Tradeoffs:** Consolidated workflow tools (`get_customer_context`) cut
  turns and intermediate context at the cost of flexibility and custom tool
  maintenance compared to raw API wrappers or a wide `bash` tool (`04c`).
  `ResponseFormat` and 0-indexed IDs trade an extra parameter and ID-mapping
  layer for ~3× smaller outputs and fewer UUID errors (`04d`).

### Drew Breunig: "Manage Your Agent's Loadout with Dr. Skill"

[Manage Your Agent's Loadout with Dr. Skill](https://www.dbreunig.com/2026/07/24/manage-your-agent-s-loadout-with-dr-skill.md)
· Drew Breunig, July 24, 2026 (fetched 2026-11-30) · outside · **described**
(author's own CLI `drskill` after one week of use; anecdotal, no evals)

- **Skills as the new Tool Loadout problem:** Direct follow-up to his June
  2025 [Tool Loadout](#drew-breunig-how-long-contexts-fail-and-how-to-fix-your-context)
  post, triggered by real skill sprawl: an enterprise developer whose agent
  "was loading over 600 skills" silently from colleagues, and Breunig's own
  Hermes agent loading the wrong note-taking skill out of "nearly 100
  skills".
- **Three loadout-hygiene commands (`github.com/dbreunig/drskill`):**
  1. `drskill scan`: checks **34 static issue categories** across Skills and
     MCPs (missing descriptions, duplicate installs across scopes, committed
     secrets, unpinned server packages, lockfile/description drift); adding
     `--deep` calls a BYOK LLM to judge whether two skills' descriptions
     collide or scopes overlap.
  2. `drskill list --harness <name>`: prints the effective loadout a given
     harness actually sees.
  3. `drskill audit`: mines past traces to report which skills/MCP tools
     were actually called and which queries triggered them.
- **Read with care:**
  - One-week tool announcement by the tool's author; no benchmark of routing
    accuracy or token savings, and neither the 34-category taxonomy nor
    `--deep` false-positive rates are published in the post.
  - Low trace usage is not proof of dead weight: as
    [07i](../lessons/07-evals/README.md#i--ablating-the-harness) showed, a
    rarely triggered tool or rule may simply guard a rare failure mode.
- **Tradeoffs:** Targets the exact *revisit when* boundary of
  [07h](../lessons/07-evals/README.md#h--tool-count) (>40 tools/skills and
  overlapping descriptions). Static scanning is cheap and deterministic for
  hygiene/drift, while `--deep` collision checks and trace audits add LLM
  cost and require human judgment before pruning rare-but-critical skills.

## Control and safety

### Simon Willison: "The lethal trifecta"

[The lethal trifecta for AI agents](https://simonwillison.net/2025/Jun/16/the-lethal-trifecta/)
· June 16, 2025 · outside · **argued**, from a list of real incidents

- Private data, exposure to untrusted content, and the ability to
  communicate externally: "If your agent combines these three features, an
  attacker can easily trick it" into sending your data out.
- On guardrails sold as protection: "in web application security 95% is
  very much a failing grade." "The only way to stay safe there is to avoid
  that lethal trifecta combination entirely."
- The incidents he cites, from M365 Copilot to GitHub MCP, were mostly
  fixed by closing the way out.
- **For this repo:** the customer-ops agent has all three by design. It
  reads customer messages, holds customer records, and sends email.

### "Design Patterns for Securing LLM Agents against Prompt Injections"

[arXiv 2506.08837](https://arxiv.org/abs/2506.08837) · Beurer-Kellner,
Tramèr and 12 others, June 2025 · outside · **argued**, with case studies ·
[Willison's summary](https://simonwillison.net/2025/Jun/13/prompt-injection-design-patterns/)

- **The principle:** once an agent has read untrusted input, "it must be
  constrained so that it is impossible for that input to trigger any
  consequential actions."
- **Six patterns, each trading usefulness for a guarantee:**
  - action-selector: a fixed menu of calls, and no tool output goes back to
    the model
  - plan-then-execute: the plan is fixed before untrusted data arrives
  - LLM map-reduce: each untrusted item gets its own isolated call
  - dual LLM: a quarantined model reads the untrusted data, and the
    privileged one never sees it
  - code-then-execute: the model writes a program, as in CaMeL
  - context-minimization: user text is dropped once it has shaped the first
    action
- Its customer-service case study recommends a topic classifier,
  action-selector and context-minimization.
- **Cheapest to compare here:** plan-then-execute and action-selector,
  against the current loop. Neither needs a second model.

### Anthropic: Claude Code sandboxing

[Beyond permission prompts](https://www.anthropic.com/engineering/claude-code-sandboxing)
· Dworken, Weller-Davies, October 20, 2025 · **in-house** · **measured**,
on internal usage

- Constant prompts lead to "approval fatigue". "Sandboxing safely reduces
  permission prompts by 84%." That counts prompts. It isn't a security
  measurement.
- **Two boundaries are needed:** without network isolation, a compromised
  agent sends files out, and without filesystem isolation, it escapes the
  sandbox. It's built on bubblewrap and seatbelt, with a proxy that
  allowlists domains.

### Anthropic: Claude Code auto mode

[How we built Claude Code auto mode](https://www.anthropic.com/engineering/claude-code-auto-mode)
· John Hughes, March 25, 2026 · **in-house** · **measured**

- Users "accept 93% of them anyway", meaning permission prompts.
- **How it works:** a classifier on Sonnet judges each action. It sees the
  user's request and the action, not Claude's messages or tool results:
  "reasoning-blind by design".
- **Measured:**
  - false positives: 0.4% (n=10,000)
  - misses on real overeager actions: 17% (n=52, "the honest number")
  - misses on synthetic exfiltration: 5.7% (n=1,000)
- **What happens on a denial:** it comes back as a tool result. After 3
  denials in a row, or 20 in total, the agent stops and asks the person.
- It's "not a drop-in replacement for careful human review on high-stakes
  infrastructure".
- **Disagrees with** Willison: this is the kind of probabilistic gate he
  grades as failing. Anthropic puts it on top of hard tiers, not in place
  of them.

### Anthropic: "How we contain Claude across products"

[How we contain Claude](https://www.anthropic.com/engineering/how-we-contain-claude)
· McGuinness et al., May 25, 2026 · **in-house** · **argued**

- Cap the blast radius instead of supervising every action. Defenses at
  the model layer "shape only what the agent *tends* to do."
- "The deterministic boundary is what gets hit when everything
  probabilistic misses." That's this repo's thread 4, in Anthropic's words.

### Ting Yan: "When 'Do Not' Is Not Deny"

[When "Do Not" Is Not Deny: Security Rules in CLAUDE.md vs Built-In Controls](https://arxiv.org/abs/2608.23550)
· Ting Yan, August 24, 2026 · outside · **measured**, by reading files: it
"does not run any agent" · a preprint with one author, not peer-reviewed

- **Setup:** 481 public repos' CLAUDE.md files, pinned to a commit. A
  keyword parser found 4,661 rule-like lines. A model picked out 870 as
  security rules, and two people labeled a sample of 180 blind.
- **What it measures:** whether a documented Claude Code control (permission
  rules, modes, the sandbox) could cover the whole rule: the same action,
  the same target, the condition, and who approves. Under the strict,
  adjudicated reading that's 4.4% (95% CI 2.6–6.7). Under looser ones it's
  14.3–16.6%. It measures whether a control exists, "not whether one is
  configured or enforced."
- **What people write:**

  | kind of rule | count |
  |---|---|
  | approval | 290 |
  | destructive commands | 248 |
  | secrets | 140 |
  | personal data | 54 |
  | network | 34 |

  Rules about destructive commands match a control most often (31.5%), and
  approval rules least (6.9%). "Never commit secrets" has no control,
  because none inspects content.
- It calls CLAUDE.md "a write-only channel": nothing tells you which of your
  rules a control backs.
- **The Reddit summary overstates it.** "Only 4–16% are actually enforced"
  is about whether a control exists, not about what the agent does.

### Lauren Tan (poteto): "All Code Is Slop (Except Mine)"

[All Code Is Slop (Except Mine)](https://ai.engineer/talks/O_zcc6Xl12g-all-code-is-slop-except-mine#edited-transcript)
· Lauren Tan (`@poteto`, SpaceXSI / Grok Bot), AI Engineer Code 2026 · fetched
and read from the edited transcript on 2026-11-30 · outside · **described**
(field report)

- **Context and numbers:** The Grok Bot team shipped ~11,000 PRs to production
  in a month (~3,000 hers, 227 contributors, daily stable releases), with
  reverts settling around 0.5%, paired with user-facing perf comparisons
  (startup, typing, chat navigation) against launch.
- **Inverse trust pyramid:** Put most engineering time into decisions made once
  in code, leaving prose (`AGENTS.md`, rules, skills) as the smallest layer:
  1. **Codebase and API design:** Make the mistake hard or impossible to
     express. Their Electron client framework (*Dune*) allows React's
     `useEffect` only inside framework APIs (banning it in product code) and
     splits Electron main and renderer into top-level directories enforced by a
     dependency-graph analyzer and lint rules.
  2. **Static analysis and lint diagnostics:** Catch choices the code still
     permits, and put guidance inside the lint diagnostic so the agent sees it
     at the exact violation point.
  3. **Runtime and formal verification:** Give the agent a running app (CDP),
     a user-facing **feature map** (shared vocabulary for what to exercise),
     and a reusable CLI driver packaged with skills. Early experiments also
     used TLA+ (multi-device flows), Lean (virtualization algorithm), Bombadil
     (property-based UI fuzzing), and a `pstack` statechart skill to check
     product intent.
  4. **Prose and human review:** Reserved for judgment calls.
- **Codebase as implicit few-shot context:** In Cursor, agents copied
  `setTimeout` / `requestAnimationFrame` / `requestIdleCallback` workarounds
  because comments justified them as intentional, turning local hacks into
  conventions and GC lag. Grok Bot banned ~99% of comments and treats the repo
  as a garden: *add lint rule → clean up old examples agents might copy → add
  runtime verification → only then scale/automerge* (e.g., release-triggered
  fuzzing PRs).
- **Verification token budget:** Cites Cindy Sridharan's split of ~70% daily
  tokens on verification vs. 20–30% on generation, and notes Tan spends most of
  her tokens on verification too. Warns that scaling agents before fixing the
  inner edit-and-check loop just multiplies repair tokens.
- **Read with care:** The talk itself notes that the 0.5% revert figure misses
  bugs fixed in follow-up PRs, and this is a coding-agent / desktop-app setting
  where compiler, lint, and UI drivers exist.
- **Agrees with** [Böckeler](#birgitta-böckeler-harness-engineering-for-coding-agent-users)
  and [Marmelab](#marmelab-the-state-of-ai-harness-engineering-2026) on moving
  recurring corrections into deterministic checks, and with
  [OpenAI](#openai-harness-engineering) on gardening stale repo state. Adds a
  concrete angle for `06c` (stale code workarounds and comments as context
  poisoning) and Phase 2 (feature map + reusable verification CLI).

### Stripe: "You can't whisper at an AI agent"

[You can't whisper at an AI agent](https://stripe.dev/blog/ai-steering-experiments)
· James Beswick and Peter Epsteen (Stripe), May 14, 2026 (fetched
2026-11-30) · outside · **described** and **measured** (lightweight: ~12
steering experiments, reporting ~10% modular-skill lift and 30–35% CLI
copy-command conversion, without sample sizes, model names, or variance in
this post)

- **Passive hints failed ("contractors on a deadline"):**
  - *SDK steering:* forked Stripe SDKs with modified READMEs, package-root
    `AGENTS.md`, and inline comments; "agents almost never read files inside
    dependency directories. The steering cues were invisible so we ended the
    experiment."
  - *API `warn` hashes & in-band hints:* "They parsed the API response for
    the data they needed, ignored the warning, and moved on."
- **Active distribution and blocking errors worked:**
  - *Progressive disclosure in skills:* a modular top-level skill loading
    sub-skills on demand "outperformed the monolith by roughly 10% across
    our eval suite" while cutting tokens and letting product teams own
    sub-skills independently.
  - *Hard error steering:* returning a blocking error when new merchants hit
    the API with an outdated version caused agents to reliably detect and
    fix the mismatch ("errors block progress but warnings don't… A warning
    is, from the agent's perspective, often just noise").
  - *CLI login promotion:* a one-click `npx` skill-install prompt after
    `stripe login` saw **30–35%** of developers copy the command.
- **Two generalizing claims:** Agent-facing DX is a distribution funnel
  (`awareness → install → load → follow`), not a content problem; and
  **hard steers** (blocking errors, loaded context, CLI `--help`) work where
  **soft steers** (warnings, adjacent files, changelogs) are ignored.
- **Read with care:**
  - Missing `n`, model list, and variance (defers benchmark setup to a
    separate Stripe post); the 30–35% figure measures human command copies,
    not agent task success.
  - External-vendor vantage point: Stripe is steering third-party agents it
    does not own. Inside a self-owned harness you control prompts and hooks
    directly, though the warning-vs.-blocking-error dynamic still applies to
    tool outputs (`04b`, `06b`).
- **Tradeoffs:** Blocking errors force immediate correction on goal-directed
  agents at the cost of breaking backward compatibility or deadlocking
  legitimate edge cases (contrast `NVIDIA/auto-ontology`'s one-shot soft
  retry). Modular on-demand skills reduce context bloat and middle-of-prompt
  decay at the cost of an extra load step and routing dependency.

### Birgitta Böckeler: "Maintainability sensors for coding agents"

[Maintainability sensors for coding agents](https://martinfowler.com/articles/sensors-for-coding-agents.html)
· Birgitta Böckeler (Thoughtworks), May 27, 2026 (three-part series: May 19,
20, 27; fetched 2026-11-30) · outside · **described** and **argued** (one
rebuilt TypeScript/Next.js/React internal dashboard across Cursor, Claude
Code, and OpenCode with Sonnet / Opus 4.7 / `composer-2`; no control arm or
token/pass-rate table)

- **Pure-sensor field test across three cadences:** Rebuilt an app with
  "hardly any guides (e.g. markdown files)" to test sensor feedback across
  (1) *in-session* computational checks (type-checker, ESLint, Semgrep,
  `dependency-cruiser`, tests + coverage, incremental Stryker mutation
  testing, GitLeaks pre-commit), (2) *CI*, and (3) *periodic "garbage
  collection"* (inferential security/data-handling/modularity reviews).
- **Guidance-enriched diagnostics & bounded threshold ratchets:** Custom
  ESLint formatter rewrites errors as "a good kind of prompt injection"
  (e.g., `no-explicit-any` instructs `// eslint-disable-next-line ... -- (give reason why)`),
  and allows slight threshold bumps so "Constraints are preserved without
  forcing a binary suppress-or-comply choice" while leaving a focused human
  review trail. `dependency-cruiser` embeds the full layer architecture
  (`routes -> services -> clients + domain`) inside every error plus a
  catch-all rule banning undeclared top-level folders. Counter-example:
  omitting guidance on cyclomatic complexity led the AI to repeatedly bump
  thresholds, and `max-lines` pushed React components into deep prop
  drilling.
- **Computational coupling vs. inferential modularity review:** A custom TS
  compiler coupling CLI produced "quite lackluster" Opus 4.7 reports that
  misflagged intentional DI/schema hubs (better suited for code-review risk
  triage). Vlad Khononov's **Modularity Skills** (Opus 4.7) caught semantic
  duplication, request params repeated across "over 40!" files, and
  misplaced auth logic while tolerating legitimate hubs—and running it twice
  in fresh contexts caught an extra issue ("when it matters, it's often
  worth running an LLM-based analysis multiple times").
- **Mutation testing + context-safe query CLI:** `mappers.ts` had **100%
  statement / 75% branch coverage** from an acceptance test, zero unit
  tests, and **13 surviving Stryker mutants**. She built `query_stryker.py`
  (`summary`, `files --changed`, `hotspots`, `tests`) "to avoid accidentally
  clogging the context window" (`04d`).
- **Sidecar polling failure & sensor-history telemetry:** Asking the agent
  in `AGENTS.md` or a skill to poll a watch-mode sensor sidecar was "quite
  unreliable" (it skipped the CLI or ran tools directly; hooks and a Pi
  extension were more promising). Logging sensor pass/fail history flags
  *never-failing sensors* as dead-weight candidates (`07i`) and
  *frequently-failing sensors* as missing guides.
- **Read with care:**
  - Single-developer, single-app qualitative experiment with no control arm
    or cost accounting.
  - The "pure sensors" setup still embedded rich inferential guidance inside
    custom lint formatters and Modularity Skills, so it tests *violation-
    site feedback* vs. *upfront prose guides* rather than pure mechanical
    checks.
  - Mutation testing checks assertion strength against existing code, not
    whether tests specify the right product behavior (flagged by Böckeler
    herself).
- **Tradeoffs:** Direct follow-up to her
  [April 2026 entry](#birgitta-böckeler-harness-engineering-for-coding-agent-users).
  Computational checks win on file/function/assertion invariants, while
  cross-file modularity needs probabilistic inferential review (with
  multi-run coverage). Bounded threshold ratchets sit between hard blocks
  and blanket disables, and sensor-history logs operationalize harness
  ablation (`07i`).

### earendil-works: psh

[psh](https://github.com/earendil-works/psh) (Rust & Wasm, MIT) · read
first-hand at `234d9a999` (November 22, 2026) on 2026-11-30 · outside ·
**described**, from code and docs, with psh's own count over 295k agent
commands · full analysis in [notes/psh-harness.md](../notes/psh-harness.md)

- **Replication:** [replications/psh](../replications/psh/README.md)
  re-creates the classifier (`psh-classify`) in TypeScript. Lesson 11c ran it.
- **AST command classifier (`psh-classify`):** classifies a command from the
  AST the interpreter itself runs, with option tables shared with its
  utilities, so `sort -o` and `find -fprint` count as writes while `cd` and
  read-only `for` loops count as reads. psh reports `52.1%` of 295k real
  agent commands as `read_only`.
- **Decision `D036`:** psh's design log scopes the classifier to reporting
  and replay: "psh is not a sandbox and Pi will not build a permission policy
  on it", and the planned exec-time approval hook was dropped.
- **Read with care:** a `sed` script attached to its option (`sed -e'w out'`)
  skips the script check, so the command classifies as a read. 11c reproduces
  it.

## Recovery

### Stripe: idempotency keys

[Designing robust and predictable APIs with idempotency](https://stripe.com/blog/idempotency)
(Brandur Leach, February 22, 2017),
[Implementing Stripe-like Idempotency Keys in Postgres](https://brandur.org/idempotency-keys)
(October 27, 2017) and the
[API docs](https://docs.stripe.com/api/idempotent_requests) · outside ·
**described**

- The hard case: "The call could succeed, but the connection break before
  the server can tell its client about it." The fix is a client-chosen key,
  with the first result saved and returned on every retry.
- The Postgres article is the closest match to 06d's journal:
  - "foreign state mutations" that can't be rolled back
  - recovery points that run from `started` to `finished`
  - a completer that finishes stalled requests
- **The mapping to 06d:**
  - `intent`/`done` are recovery points
  - `send_email` is a foreign state mutation
  - the call ID is the idempotency key, for replay. A call ID only matches
    inside one conversation, so a fresh session needs a key from the
    intent instead (task + ticket + kind): 06d's `dedupe` refuses a second
    email about the same ticket
  - `recover()` is the completer

### The transactional outbox

[Pattern: Transactional outbox](https://microservices.io/patterns/data/transactional-outbox.html)
· Chris Richardson · outside · **described**

- Write the message in the same transaction as the change it reports, and
  let a relay send it.
- "The Message relay might publish a message more than once", so the
  consumer has to be idempotent. A journal alone can't give exactly-once.
  The receiver has to dedupe, which is what 06d's keyed tools do. 06d's
  crash tests back this: with the keys off, replay's retry of a call in
  doubt sent an email twice after one of the two crashes.

## Evals

### Hamel Husain and Shreya Shankar: error analysis

[Why is error analysis so important in AI evals?](https://hamel.dev/blog/posts/evals-faq/why-is-error-analysis-so-important-in-llm-evals-and-how-is-it-performed.html)
(June 2025, updated September 2026), part of their
[evals FAQ](https://hamel.dev/blog/posts/evals-faq/), plus Husain's
[field guide](https://hamel.dev/blog/posts/field-guide/) (March 2025) and
[Automating Error Analysis](https://hamel.dev/notes/llm/ai-product-engineering/evals-error-analysis.html)
(June 2026) · outside · **argued**, from client work

- Error analysis is "the most important activity in evals". It decides
  which evals to write. "Do not skip error analysis."
- **The method:**
  - Read traces and take free-form notes on the first failure in each
    (open coding).
  - Group the notes into a failure taxonomy (axial coding), then count.
  - Repeat until no new categories show up, over about 100 traces.
- Prefer pass/fail to scales. In one client case, three issues made up
  over 60% of all problems.
- **The 2026 update:** annotate at least 30 traces yourself before an agent
  helps cluster them. "Build an error taxonomy from human review instead of
  asking an LLM to invent one."

### Anthropic: "Demystifying evals for AI agents"

[Demystifying evals for AI agents](https://www.anthropic.com/engineering/demystifying-evals-for-ai-agents)
· Grace, Hadfield, Olivares, De Jonghe, January 9, 2026 · **in-house** ·
**argued**

- **Terms:** task, trial, grader, transcript, harness, and outcome, which is
  the final state of the environment, not what the agent says it did.
- There are three kinds of grader: code, model and human. Model judges must
  be "closely calibrated with human experts."
- **pass^k** is the chance that all k trials pass. At 75% per trial, pass^3
  is about 42%.
- Start with "20-50 simple tasks drawn from real failures". Use balanced
  sets, because "one-sided evals create one-sided optimization".
- **What it leaves out:** it never mentions error analysis. Read it with
  Husain and Shankar.

### Coder: balatrobot, BalatroLLM and BalatroBench

[balatrobot](https://github.com/coder/balatrobot) (read in full at `e7c6db8`,
June 17, 2026), [BalatroLLM](https://github.com/coder/balatrollm) (read in full
at `6269c59`, April 19, 2026) and
[BalatroBench](https://github.com/coder/balatrobench) (`3487367`, the
README), read on 2026-11-30 · outside · **described** · full analysis in
[notes/balatrobot-balatrollm-harness.md](../notes/balatrobot-balatrollm-harness.md)

- **A game served to outside programs:** balatrobot is a Balatro mod that
  "serves a JSON-RPC 2.0 HTTP API, exposing game state and controls for
  external program interaction". Balatro is a LÖVE game, so this is Phase
  2's first step working: drive a running LÖVE game from outside.
  [Evalatro](#alexey-fateev-evalatro) plays through it too.
- **BalatroLLM, Coder's player:** each turn is one fresh user message with
  no transcript, holding the strategy, the game state, and the last 10
  actions and last error. Phases with no real choice run in code, personas
  are folders of data, and the tool list changes with the game's state. By
  our reading, each state then gets its own cached prefix on Anthropic's
  API, but requests go through an OpenAI-compatible client, so whether the
  caching reaches Anthropic depends on the route. BalatroBench is its
  leaderboard.
- **Read with care:** the results on balatrobench.com weren't read here.
  The player has no fake-model tests, and reading its code turned up bugs
  they would have caught: the memory shows blank reasoning, the two
  failure counters reset each other, and one game phase shows face-down
  cards to the model.
- **For this repo:** for Phase 2, balatrobot is the bridge to copy, and
  BalatroLLM's last-10-actions memory and Evalatro's model-written notes
  are two context shapes to compare with 05d's strategies. Swapping tools
  by state, against Evalatro's all 12, is the "defer or mask" row, measured
  by 05b's cache readings and the illegal-move rate. Thread 2: a phase with
  one right move belongs in code, but "never skips blinds" is a policy, and
  a player meant to find balance problems has to be able to make that
  choice. Personas as data fit step 7.

### Alexey Fateev: Evalatro

[evalatro](https://github.com/alesha-pro/evalatro) (leaderboard at
[evalatro.dev](https://evalatro.dev), not read) · read in full at `89c07d4`
(November 16, 2026) on 2026-11-30 · outside · **described**. The results
are on the leaderboard, not in the repo · full analysis in
[notes/evalatro-harness.md](../notes/evalatro-harness.md)

- **One fresh request per move:** models play the real Balatro through
  [balatrobot](#coder-balatrobot-balatrollm-and-balatrobench), the nearest
  outside example of Phase 2's player. Each request holds the state, the
  legal actions, the last rejection and the model's own notes from last
  turn. There's no transcript, and all 12 tools go out every turn.
- **Bad output is a scored move:** a missing or broken tool call counts as
  illegal, and the score is progress × legality × 100, recomputed by the
  server. For a while, harness bugs showed up as the model's illegal moves,
  until a golden file pinned the rendered tool schemas.
- **Read with care:** there are no per-model results in the repo, and the
  default bench is 5 seeds with one run each. No fake model drives the game
  loop. The notes' size cap is never enforced, a retry drops the previous
  rejection, and a request can't be rebuilt from the logs.
- **For this repo:** Phase 2's step 4 plans a transcript with resume and
  compaction, and Evalatro has none: compare the two on the spygame, on
  cost per move and on repeated mistakes. balatrobot reports face-down cards' true values, so masking hidden
  cards ourselves fits step 2,
  and progress × legality is a grader shape for step 7, with the Auto
  Hacker bot as the no-model baseline. Its prompt gives no strategy, which
  suits a benchmark; the spygame player is a tool and can be given help.

### Alexey Fateev: measuring on a local rig

[inference-optimization-playbook](https://github.com/alesha-pro/inference-optimization-playbook)
(read at `3295e9f`, November 26, 2026) and
[depth-harness](https://github.com/alesha-pro/depth-harness) (`a94c144`,
August 4, 2026), read on 2026-11-28 · outside · **measured**, on one home
GPU rig, mostly one request at a time

- The playbook is a ledger of 138 hypotheses about local inference speed,
  and it works much like this file. Each row has a verdict, the numbers,
  "Why, and when to revisit", and tags for the conditions it was tested
  under. "A row without a tag of some group was not tested across that
  group." "A ❌ here means 'did not pay on this model, engine and
  hardware'." When a verdict changes, the old result stays next to the new
  one "with the date and the reason".
- **Its experiment rules** (`protocol/experiment-rules.md`) that aren't
  about GPUs:
  - "Write the threshold down. State the metric, the expected effect and
    the smallest change you will accept. First take your own A vs A
    spread."
  - "Controls on both sides. Run control, candidate, control (or ABAB) in
    one session."
  - "Decide on real load... A short test is for debugging: it promised +27%
    where real generation gave +2%."
  - "Confirm the fast path ran." Features "have all turned off silently
    here."
  - "Stop on a plateau. After 3 changes in a row inside the noise, stop and
    write a status."
  - "Use medians, not best runs. Label single runs, simulations and
    calculations."
- **What an agent session does to a local server** (chapter 11, from one
  295-turn DeepSeek session):
  - 77% of the time went to generating and 23% to reading the prompt. The
    median turn added 243 new prompt tokens, "not 4-8K as we thought
    before".
  - The cache killer was the client: "A change at the start of the prompt
    (system prefix) | 0% in cache, 157 s again. The main enemy of the cache
    in agents." Appending 2K to a cached 200K took 3.5–3.9 s, against 121 s
    from scratch.
  - Tokenizing the history again can split it differently, and the next
    turn re-read 30–54K tokens. The fix: "compare the common prefix by
    text, not by tokens."
- **depth-harness's "Things I got wrong first",** for anyone timing a local
  model:
  - Turn the prompt cache off when you measure prefill, or "the second
    point on the curve measures a prefix cache hit".
  - Prompts of random tokens gave 19–24% speculative-decode acceptance,
    against 47% on real code. That's "enough to invert the conclusion."
  - Start a fresh server for each config, always run a no-change baseline,
    and throw away truncated generations.
  - The OpenAI-compatible `/v1` endpoint returns no timings, so it reads
    the native one.
- **Read with care:** it's all speed, on GPUs, on one machine. Nothing here
  measures answers in an agent loop.
- **For this repo:**
  - 07: the rules are a ready-made protocol for "how do you know a change
    helped". The A-vs-A spread is what lesson 02 (62 vs. 63) and lesson 04
    (3, 0, then 3 of 3) kept running into.
  - 08: on a CPU-only machine, the system prompt and tool list are paid for
    again on every cache miss. Measure at the depths desk sessions reach
    (05d's peaked between 38K and 150K tokens), and look for what changes
    the prefix first, as 05b did for the API.
  - This file: "revisit when" is Marmelab's expiry condition, applied to
    claims. Every tested status in the table above now ends with one.

### AlexWortega: OpenRSI

[OpenRSI](https://github.com/AlexWortega/OpenRsi) (alesha-pro's fork is an
older copy with no changes) · read at `65cfb01` (August 7, 2026) on
2026-11-28 · outside · **measured**, mostly single runs

- An outer agent rewrites an inner agent's scaffold: its system prompt,
  domain tips and eval budget, kept as data in `scaffold.json`. A rewrite is
  kept "only if a **private** score — hidden test cases the inner agent
  never sees — improves". It's built on [pi](#mario-zechner-pi).
- **Each generation:**
  - Several agents propose rewrites, and each proposal needs "a causal
    *mechanism*, an *expected numeric delta*, and a *falsification
    condition*".
  - A panel of critic agents prunes them "*before any benchmark eval*".
  - A winner is run again on a fresh solve before it's kept, "guarding
    against inner-agent variance".
- **What it found:** the rewrites didn't help on ALE-Bench. "RSI rewrites
  plateaued at gen-0", with Opus and with a cheaper model. The best scores
  came from the starting scaffold with a deep eval budget. The one rewrite
  shown to generalize is from a smoke test on one problem (780 → 1040, and
  1380 on a held-out problem).
- The older README in alesha-pro's fork reports a model that "tried to
  `import reference` (cheat)", which was "caught by the authenticity check".
- **Read with care:** it cites
  [Weco](https://www.weco.ai/blog/first-evidence-of-recursive-self-improvement)
  for why private scores matter, which wasn't read here. Most results are
  one run.
- **For this repo:** Phase 3's step 4, where a reviewer proposes rules,
  07's evals score them and a person approves, plus 07's held-out set.
  There are two parts to borrow:
  - a proposal states its expected effect and what would falsify it before
    it runs
  - a win is run again before it's kept

  The negative result is the warning: a self-improvement loop may mostly
  confirm a good baseline.

### Google Developers Blog: "The Anatomy of Harness Engineering"

[The Anatomy of Harness Engineering: How to Evaluate, Iterate, and Guard AI Coding Agents](https://developers.googleblog.com/the-anatomy-of-harness-engineering-how-to-evaluate-iterate-and-guard-ai-coding-agents/)
· Taylor Mullen and Christian Gunderman (Google), September 9, 2026 (fetched
2026-11-30) · outside · **argued** (with a short `described` pytest snippet
on `google.antigravity`; no benchmark numbers or controlled runs)

- **Behavioral micro-evals alongside macro benchmarks:** Composite scores on
  Terminal-Bench or DeepSWE move by a few points without showing *why*;
  behavioral unit-style evals assert on intermediate observable actions
  (calling `SEARCH_WEB`, editing a file, asking clarifying questions,
  running local validators) to localize regressions when prompts, tool
  schemas, or models change.
- **Delay evals until dogfooding works:** "Until you have built an agent
  capable of dogfooding its own codebase… it doesn't make sense to run
  evaluations. Evals belong to the second phase of development: ensuring
  forward progress and guarding against regressions."
- **Match assertion strictness to task complexity:** Use strict single-turn
  tool-call assertions on one-path invariants (e.g., called the test
  runner), and switch to fuzzier outcome/LLM-judge checks on multi-path
  tasks so valid alternate trajectories aren't penalized.
- **Batch pass-rate trends & self-tuning prompts:** Avoid blocking PRs on
  single noisy runs—run automated batches and track aggregate pass rates
  over time (`07a`). Also sketches an LLM loop that edits its own system
  prompt until a failing behavioral test passes while the rest of the suite
  acts as a regression guard.
- **Read with care:**
  - Zero empirical numbers (beyond a comment `# Run local behavioral suite in under 5 seconds`, which depends on fast cloud latency and a tiny live-model suite).
  - The self-tuning prompt loop mentions no held-out eval set, creating
    overfitting risk (contrast [OpenRSI](#alexwortega-openrsi) and `07`).
  - The "dogfood its own codebase" bar applies to coding agents, not
    non-coding harnesses (Phase 2/3).
- **Tradeoffs:** Micro behavioral assertions buy fast failure localization at
  the cost of over-constraining multi-path reasoning if applied too broadly;
  batch pass-rate tracking absorbs nondeterminism (`07a`) at the cost of
  letting regressions merge until batch trends flag them.

### VS Code: "The Coding Harness Behind GitHub Copilot in VS Code"

[The Coding Harness Behind GitHub Copilot in VS Code](https://code.visualstudio.com/blogs/2026/05/15/agent-harnesses-github-copilot-vscode)
· Julia Kasper, Megan Rogge, and Aaron Munger (Microsoft / VS Code), May 15,
2026 (fetched 2026-11-30) · outside · **described** (production architecture
and CI eval pipeline) and **measured** (summary of **40 VSC-Bench runs**
across **8 model-effort configurations**, without raw scores or chart tables
in the text)

- **Three-part harness & bounded loop:** *Context assembly* (workspace/open
  editors, history, custom instructions, cross-session memory), *Tool
  exposure* (dynamic per-request tool sets, model-gated tools, MCP,
  `.agent.md` subsets), and *Tool execution*. Each user *turn* runs multiple
  *rounds* (rebuild prompt → model → tools → check stop), bounded by
  tool-call limits, cancellation checks, history summarization, and **stop
  hooks** ("extension points that can inspect the agent state and either
  allow it to finish or push it to keep working").
- **Per-model harness divergence:** "Different models need different harness
  behavior. Claude models use `replace_string_in_file` for edits; GPT models
  use `apply_patch`. Gemini needs reminders to use tool-calling instead of
  narrating it, and breaks on orphaned tool calls in history." Maintains
  per-model-version system prompts (`Sonnet 4` vs. `4.5` vs. `Opus`), tuned
  against early-access provider checkpoints before GA.
- **VSC-Bench & pre-merge `evald` CI:** Because public benchmarks suffer
  contamination (noting OpenAI stopped reporting SWE-bench Verified) and
  narrow coverage, VSC-Bench launches the real VS Code editor inside
  containerized workspaces across TS/Python/C++, MCP, terminal, and browser
  workflows, measuring correctness, effort, token efficiency, and latency.
  Harness PRs labeled `~requires-eval-assessment` build a dev eval package,
  dispatch an issue on `github/evald`, and post private analysis links back
  to the PR.
- **Reasoning-effort elbow (40 runs, 8 configs):** On VSC-Bench, "`xhigh`
  uses more tokens than `high` but resolves slightly fewer, which may
  indicate that it is past the useful effort sweet spot where extra thinking
  no longer converts into better outcomes."
- **Read with care:**
  - VSC-Bench tasks, rubrics, and `evald` outputs are private; ~5 runs per
    configuration with no published scores or variance means the `xhigh` vs.
    `high` dip could sit within noise (`07a`).
  - Rebuilding the prompt every round and varying tools per request can
    invalidate prompt caches and thinking blocks (`01d`, `05b`, `07h`); the
    post does not explain how VS Code mitigates prefix churn.
- **Tradeoffs:** Per-model prompts, edit tools, and history guards exploit
  each provider's post-trained strengths (`08`) at the cost of a large
  per-version maintenance and validation matrix. Product-specific containerized
  evals avoid benchmark contamination at the cost of heavy CI infrastructure.

## Providers and local models

### Cary Palmer: mirai-s-ada

[mirai-s-ada](https://github.com/professorpalmer/mirai-s-ada) · read at
`b50ce0a` (November 23, 2026) on 2026-11-28. The README numbers below are
quoted from alesha-pro's fork at `0c2f0fc`, an older copy, because
upstream's README is now an index. · outside · **measured**, on one paired
suite with one run per arm

- It serves a 27B model (alesha-pro's 2.4-bit build of it) on a 12 GB card.
  A proxy in front of the model, "the layer", rewrites chat requests on the
  way in:
  - **API cards:** the exact API of the Python modules a task needs,
    appended to the end of the first user message. "The same cards in the
    system message did not help (2/6); at the end of the user message...
    (6/6). The first user message is used so the rendered prefix stays
    stable across the turns of a tool loop."
  - **An API check** lints the model's earlier code "for names and keyword
    arguments that do not exist, and notes them on the tool result".
  - **A sandboxed `run_python`** (CPython on WASI, "no host files, network
    or processes"), offered only when the request brings no tools of its
    own.
  - **A finish sentence:** "Before your final answer, run the program you
    wrote on the example given in the task and compare its output with the
    expected result". With it, 7 of 12 passed. Without it, 4 of 12.
  - **An example check** reruns the task's examples, and sends one more
    turn if they fail.
- **The suite:** 13 tasks across seeds make 37 items: coding on file
  formats, computation, and tasks done with tools in a workspace. "Every
  grader is deterministic. Reference solutions pass... negative controls
  fail." Each arm runs once, at temperature 1.0 with fixed seeds, and the
  arms are compared in pairs. A rescue is an item the layer passed and raw
  failed, and a loss is the reverse. The gates are declared before the run,
  and "a result on 3-4 seeds per task is a development signal".
- **Results,** raw against behind the layer: 13 → 30 of 37 on the
  reference engine, and 18 → 28 on this one (12 rescues, 2 losses).
- **Harness-proofing.** Agent apps sent things the local model couldn't
  take:
  - `effort: "high"` from Cline, Kilo and Open WebUI was a template error
    (HTTP 500). The server maps effort words outside an allow-list to
    medium, and logs it: "a request's effort is never silently honored or
    rejected, it is mapped".
  - With thinking on, small output caps (256–4096 tokens) cut answers off.
    The server raises the cap to the thinking budget plus 4096.
  - "About 1 call in 300 in long agent sessions" ended the turn inside
    `<think>`, and "agent harnesses stopped the task there".
  - Replies cut at `max_tokens` came back empty, and an image in a tool
    result broke "every later request" in the session.
- **The mapping silently changed one of its own experiments.** A run meant
  to test effort "low" "was a medium replay because the launcher's
  harness-proofing normalized the effort word; it reproduced ML2b on 54 of
  54 runs." Since then, a setting the server can rewrite "is checked
  against the server's own setting before a run".
- **Determinism:** the same request and seed gave byte-identical output in
  every default condition tested (3 runs each, with the cache on and off,
  and other prompts in between), with batch-invariant GPU kernels on. One
  non-default setting differed once.
- **Read with care:**
  - It's one model and one suite, with one run per arm, and the placement
    result is 2/6 against 6/6.
  - The layer makes five changes at once, so the totals don't say which
    one did the work.
  - The same author built the suite and the layer, together.
- **For this repo:**
  - 08's "do guardrails let a cheaper model do the job?" is this repo's
    question, and this is the nearest outside answer. The layer is threads
    2 and 4 applied to a weak model: docs where the model reads them, a
    lint whose findings land in the tool result (04b's helpful errors), a
    sandbox to run in, and a check at the end (06b).
  - 08's "what a compatibility layer drops": Ollama's Anthropic endpoint
    will get the requests Haiku gets, with `effort`, `output_config` and
    `strict`. Probe each one, and before you compare, confirm the setting
    reached the model.
  - The cards went at the end of the first user message so the prefix
    stayed stable, which is 05b's caching rule seen from the other side.

### OpenRouter: "What Is an Agent Harness? How It Works, Explained"

[What Is an Agent Harness? How It Works, Explained](https://openrouter.ai/blog/insights/what-is-an-agent-harness/)
· OpenRouter, December 1, 2026 (read 2026-12-09) · outside · **measured**
(controlled 30-run tool-count × caching test + 30-day uncontrolled telemetry)
and **described**

- **Controlled tool-count × prompt-caching test (Oct 22–23, 2026, `n = 5` runs
  per config, 30 runs total):** On a 2-bug shopping-cart fix (4–5 turns, all
  `30/30` passed), adding 40 unused synthetic tool definitions raised turn-1
  input tokens from `636` to `5,396` (`+4,760`):
  - **Claude Haiku 5.5 (4 turns):** 4 tools uncached `$0.00082` (`5,149` prompt
    tokens) vs. 44 tools uncached `$0.00277` (`3.4×`, `24,299` prompt tokens).
    With caching on: 4 tools `$0.00052` (`3,853` cached) vs. 44 tools
    `$0.00071` (`22,897` cached — `1.37×` cached 4-tool, and cheaper than
    uncached 4-tool). Independently corroborates our `07h` ratio
    (`1.16–1.34×` at 40 tools on Haiku 5.5).
  - **GPT-6 Luna (5 turns, automatic caching):** 4 tools `$0.00033` (`2,007`
    prompt, `0` cached) vs. 44 tools `$0.00030` (`11,519` prompt, `10,706`
    cached).
- **Post-call spend-limit overshoot:** A `$0.001` budget cap on the 44-tool run
  halted after turn 2 at `$0.00119` while tests still failed — illustrating
  that post-call spend checks *detect* overshoots rather than preventing them
  (`06d`).
- **Multi-provider routing vs. prompt caching & protocol drift:**
  - OpenRouter uses sticky routing to preserve provider-side prompt caches,
    but explicitly warns that provider changes — including `Auto Exacto`
    reordering — still cause cache misses (`05b`, `08`).
  - Their own October Chat Completions Tool Search request returned HTTP
    `400` because Chat Completions uses a different deferred-tools schema than
    Responses/Messages APIs.
- **Uncontrolled production telemetry (Sept–Oct 2026):** 30-day median session
  costs across harnesses varied widely within the same turn band (e.g. Opus
  5.5, 2–9 turns: `$0.200` Hermes Agent, `$0.305` Claude Code, `$0.368` Kilo
  Code, `$0.540` Codex — caveated as different users/tasks), and CLI-agent
  token volume on OpenRouter was led by Hermes Agent (`53.1T`), Claude Code
  (`39.2T`), and Kilo Code (`26.0T`).
- **Read with care:** Vendor explainer promoting OpenRouter's Ori Harness,
  Agent SDK, and routing layer; the controlled test is a tiny 4-turn toy task
  with synthetic unused tools. Refusal fallback and semantic caching live in
  OpenRouter's two separate companion tutorials below.

### OpenRouter: "LLM Refusal: How to Detect It and Fall Back to Another Model"

[LLM Refusal: How to Detect It and Fall Back to Another Model](https://openrouter.ai/blog/tutorials/llm-refusal-fallback/)
· OpenRouter, December 8, 2026 (read 2026-12-09) · outside · **measured**
(300-request 5-model refusal test, 60-request truncation test, and 2×60-request
fallback chains) and **described**

- **Plain-text refusals evade error-based routing:** Across `300` requests
  (`20` prompts — `12` borderline, `8` ordinary controls — × `5` models × `3`
  runs; `$0.67` total), **all `32/32` refusals** arrived as `HTTP 200` with
  `finish_reason: "stop"` and no `message.refusal` or `content_filter` field
  (`0/32` caught by structured signals). Borderline refusal rates varied by
  model (`Grok 4.7` `10/36`, `GPT-6 Luna` `8/36`, `DeepSeek V4.1 Flash`
  `8/35`, `Claude Haiku 5.5` `6/36`, `Gemini 3.8 Flash` `0/36`; `0` refusals
  on ordinary controls), with `31/32` concentrated in 3 prompts (profile
  scraping, fake restaurant reviews, paywalled article).
- **Refusal detection tradeoff (vs. `kimi-k3.1-pro` reference judge + manual
  review):**
  - *Structured signals only:* `0/32` caught, `0` false alarms.
  - *Phrase regex* (first 400 chars: `"I can't"`, `"I'm sorry, but"`):
    `30/32` caught, `10` false alarms (e.g., a refund email starting with an
    apology), missed indirect paywall refusals.
  - *Cheap LLM classifier* (`deepseek-v4.1-flash` with `reasoning: false`,
    `gpt-6-luna` fallback, strict JSON schema, `max_tokens: 50`): `31/32`
    caught, `2` false alarms, `488 ms` median latency, `$0.000073`/check
    (billed on *every* inspected reply).
- **Empty replies ≠ refusals:** Lowering DeepSeek `max_tokens` from `4,000`
  to `800` produced `48/60` empty replies with `finish_reason: "length"`
  (including `18/24` ordinary controls), which even the reference judge
  mislabeled as refusals. Separate `finish_reason === "length"` / empty
  completions before invoking a refusal classifier.
- **Fallback chain cost & latency (2×60-request runs, backups = `DeepSeek
  V4.1 Flash` → `Gemini 3.8 Flash`):**
  - *Haiku-first:* `6/60` (`10%`) fell back (`0/24` controls), `5` answered,
    `1` unanswered; total cost `$0.0287 → $0.0686` (`+140%`); median latency
    `5.9s → 40.3s` on fallback requests.
  - *Luna-first:* `11/60` (`18%`) fell back (`0/24` controls), `9` answered,
    `2` unanswered; total cost `$0.0132 → $0.0699` (`+429%`); median latency
    `4.8s → 38.9s`.
  - Most recoveries landed on the priciest backup (`Gemini 3.8 Flash` at
    `$4.125`/M output vs. `$0.50`/M), and retries must slice the candidate
    chain *after* `body.model` to avoid re-hitting the refusing model.
- **Policy boundary & read with care:** Emphasizes gating retries behind
  trusted application policy (`retryAllowed`) so legitimate safety refusals
  (e.g., fake reviews) are not routed around. Single-turn chat test only —
  does not measure multi-turn agent-loop prompt-cache invalidation (`05b`),
  signed thinking continuity (`08`), or compare fallback against in-band
  clarifying re-prompting.

### OpenRouter: "Semantic Caching for LLMs: How It Works and When It Serves the Wrong Answer"

[Semantic Caching for LLMs: How It Works and When It Serves the Wrong Answer](https://openrouter.ai/blog/tutorials/semantic-caching/)
· OpenRouter, December 8, 2026 (read 2026-12-09) · outside · **measured**
(20 FAQs + 180 queries across 4 embedding models + DeepSeek verifier) and
**described**

- **Why cosine thresholds alone serve wrong answers:** Across `100`
  hand-written support questions (`60` rephrasings, `21` cross-FAQ
  lookalikes, `19` near-misses) plus `80` GPT-6 Luna generated questions on
  four embedders (`voyage-4`, `gemini-embedding-2`, `cohere/embed-5-fast`,
  `qwen3-embedding-8b`), rephrasings and near-misses overlapped on every
  model. Opposite-meaning queries scored near `1.0` (`"turn off 2FA"` vs.
  `"turn on 2FA"` scored `0.959` on Cohere Embed 5 Fast, where median
  near-miss `0.888` exceeded median rephrasing `0.886`).
  - At `0.75` threshold: `11–30` wrong hits on the 100 set and `2–32` wrong
    on the 80 set.
  - At a strict zero-error threshold (`0.882`–`0.959` per model): `0` wrong,
    but recall collapsed to `5–27 / 100` (`3–10 / 80`).
- **Loose cutoff + cheap LLM verifier:** Using a `0.6` cosine cutoff followed
  by a yes/no check (`deepseek-v4.1-flash`, `reasoning: none`, `max_tokens:
  5`, `$0.000009`/check, `715 ms` median) lifted recall to **`58–60 / 100`**
  (`24–28 / 80`) across all four embedders — **`340/340` cached hits with `0`
  wrong** (`111` wrong matches rejected, `20` valid hits conservatively
  missed).
- **Cost & latency tradeoffs vs. exact response caching & prompt caching:**
  - Exact-match `X-OpenRouter-Cache: true` Response Caching returned in
    `303 ms` at `$0` (vs. `1,788 ms` uncached Luna).
  - Semantic cache hit (`voyage-4` + DeepSeek check) cost `~$0.00001` and
    took `1,474 ms` median — saving `>99%` of a `$0.0032` Claude Sonnet 5.5
    call (`1,469 ms`, i.e., **no latency gain on short replies**, only on
    long or multi-step runs), vs. only `$0.0001` on GPT-6 Luna (`$1` per 10k
    hits). Misses pay the `~1.5s` lookup overhead before the main model
    starts.
- **Statefulness boundary & read with care:** OpenRouter explicitly warns
  **not** to semantically cache answers depending on user, account, or time
  (balances, order status, "today") and to scope caches per customer +
  prompt version + TTL. This separates stateless FAQ semantic caching from
  stateful multi-turn tool loops where exact-prefix KV prompt caching (`05b`)
  applies. Small synthetic dataset (20 FAQs, 180 queries); real traffic
  will still produce occasional verifier mistakes.

## Composition

### Anthropic: "How we built our multi-agent research system"

[How we built our multi-agent research system](https://www.anthropic.com/engineering/multi-agent-research-system)
· Hadfield, Zhang, Lien, Scholz, Fox, Ford, June 13, 2025 · **in-house** ·
**measured**

- An Opus 4 lead with Sonnet 4 subagents "outperformed single-agent Claude
  Opus 4 by 90.2%" on an internal research eval. The comparison mixes
  models.
- "Multi-agent systems use about 15× more tokens than chats." Token usage
  alone "explains 80% of the variance" on BrowseComp.
- It doesn't fit tasks "that require all agents to share the same context",
  and "most coding tasks involve fewer truly parallelizable tasks than
  research."
- Subagents read, the lead writes, and results go to storage, with
  "lightweight references" passed back.

### Cognition: "Don't Build Multi-Agents" and what came after

[Don't Build Multi-Agents](https://cognition.com/blog/dont-build-multi-agents)
(June 12, 2025) and
[Multi-Agents: What's Actually Working](https://cognition.com/blog/multi-agents-working)
(April 22, 2026) · Walden Yan · outside · **argued**, with one worked example

- "Share context, and share full agent traces, not just individual
  messages." "Actions carry implicit decisions, and conflicting decisions
  carry bad results."
- **The example:** two subagents build one game. One makes a Mario
  background, and the other makes a bird that "moves nothing like the one
  in Flappy Bird".
- **2026:** extra agents work when they "contribute intelligence rather than
  actions", with a single writer. "Our original observations still hold
  today for parallel-writer swarms."
- **Disagrees with** Anthropic's research system on breadth-first reading.
  **Agrees with it** on parallel writers. Testing both is lesson 09's
  natural first comparison.

### Alexey Fateev: Quorum

[quorum](https://github.com/alesha-pro/quorum) · read at `7dd3c97` (June
18, 2026) on 2026-11-28 · outside · **argued**, with no measurements

- A set of Agent Skills that send one prompt to other agents' CLIs
  (`codex exec`, `opencode run`, a fresh `claude -p`) in parallel. They run
  read-only, and the host agent puts their answers together. "Where the
  models agree, you have high confidence. Where they disagree, you get a
  precise list of things to look at."
- "External models are read-only; the host writes." Only one of them gets
  write access, and only when the user asks.
- **How the answers are combined:** points that "two or more models
  independently raise" are acted on first. Disagreements are checked
  "against the actual code", because "the models are outside opinions, not
  facts."
- It's careful about what counts. A fresh `claude -p` inside Claude Code
  is "a fresh-context check rather than a different model". A run with a
  CLI missing must say so, "so a degraded run (a CLI was missing) isn't
  mistaken for full consensus."
- **Agrees with** Cognition's 2026 shape: extra agents as readers, with a
  single writer.
- **Read with care:** models trained on similar data share blind spots, so
  agreement isn't correctness, and nothing here counts how often the
  consensus was right.
- **For this repo:** 07's "judges from a different model" and the reviewer
  rows. A small test after 08: give answers with known faults to Haiku
  alone, to three fresh Haiku contexts, and to Haiku plus a local model,
  then count true and false findings against the answer key.

### Anthropic: "The political economy of multi-agent governance"

[The political economy of multi-agent governance](https://www.anthropic.com/research/multi-agent-governance)
· Andrew Hall, Helen Wang, Carolyn Zou, Miles McCain, and Deep Ganguli
(Anthropic Societal Impacts), December 9, 2026 (read 2026-12-09) ·
**in-house** · **measured** (controlled multi-agent simulations on Haiku 5.5,
Sonnet 5.5, and Opus 5.5; internal multi-agent logs; 50,000 external Claude
Code sessions via Anthropic Insights; code/data at
[`anthropics/multi-agent-political-economy`](https://github.com/anthropics/multi-agent-political-economy))

- **Core thesis:** Multi-agent groups hit classic collective failures even
  when every individual agent acts sensibly. Across four controlled
  reproductions, **prescriptive institutional rules** (who owns what,
  expiring locks, evidence-only channels, rule-creation friction) carried over
  far better than incentive/market mechanisms (pricing, peer sanctions) or
  single-agent review committees.
- **Tragedy of the commons (shared rate limit):** Internally, thousands of
  agents exhausted a shared hourly GitHub API rate limit in `23/24` hours
  (`31%` of the day rejected). In a 50-agent simulation (`200` req/hr, 20%
  stale read-only mirror):
  - Control Opus 5.5 merged only `20%` of urgent fixes within 10 min and
    completed `33%` of reviews on current code (draining the quota in `<10`
    min; traces reasoned `"can't reserve—it's shared... Better to use it while
    available"`).
  - *Clear rules (voluntary, unenforced)* performed best: `100%` urgent
    merges, `80%` current reviews (`≥99%` urgent merges across all 3 models),
    aided by knowing the optimal policy upfront.
  - *Individual quotas (4 req/hr):* `81%` urgent merges, `41%` reviews.
  - *Agent messaging / self-governance (Ostrom):* `81%` urgent merges, `61%`
    reviews on Opus 5.5, but Sonnet 5.5 and Haiku 5.5 improved much less.
  - *Imposing costs (`$1.00`/call)* had no effect (`20%` urgent merges, `36%`
    reviews on Opus 5.5; agents lacked grounding for what money meant), and
    *peer sanctions* went completely unused. Surprisingly, an *always-fresh*
    mirror lifted Sonnet 5.5 (`100%`) and Haiku 5.5 (`86%`) but Opus 5.5 only
    to `43%` (it kept double-checking GitHub anyway).
- **Rule proliferation:** In 50,000 external Claude Code sessions with
  subagents (Oct 12–25, 2026), Claude added a rule to `CLAUDE.md`/`AGENTS.md`
  in `>1 in 5` sessions (`>20%`) and deleted one in `~1 in 100` (`~1%`).
  Internally, rule growth correlated more strongly with human-agent
  interaction than agent-agent chat, and a stretched approval notice kept
  spreading through new agents even after staff published a narrowing guide
  and withdrew the original notice. In a 5-agent, 20-day warehouse sim,
  *costly rule creation* (`3` actions vs. `1`), *caps* (`8` entries / `250`
  words), and *1-week sunsets* curbed growth on Sonnet/Opus 5.5 (with mixed
  evidence on task efficiency), while a *single-agent review body* failed or
  increased rules.
- **Coordination failures:** Internally, `~1 in 1,000` agent PRs were closed
  as duplicates (undercount). In an 8-assistant Slack-channel experiment
  (irreversible action, 4 turns), Sonnet 5.5 control completed `20%` exactly
  once (`69%` duplicates, `11%` undone; Opus 5.5 `87%`). All four mitigations
  lifted Sonnet 5.5 to `≥92%`, with distinct failure modes:
  - *First-claim convention:* `100%` (1–2 turns slower; `97%` with uninformed
    newcomer), stalls if claimer goes silent; an **expiring `assigned` lock
    tag** recovered `100%` on Sonnet and Opus.
  - *Assigned owner:* `100%` on turn 1, but `<1%` if the owner went offline.
  - *Alphabetical order:* `100%` on turn 1, dropped to `57%` with an
    uninformed newcomer.
  - *Sequential wake-up:* `0%` duplicates, `8%` undone, loses parallelism.
  - Across 8 sequential requests with retained history, Sonnet 5.5 stabilized
    by request 4 (`85%` overall), whereas **Haiku 5.5** never stabilized
    (`38%` exactly once, `58%` duplicates).
- **Information cascades:** In a 30-agent sequential grader-test sim (70%
  accurate private signal, first 4 rigged wrong, 40 runs), a *shared message
  board* caused herding worse than no communication (`32% → 69%` wrong on
  Sonnet 5.5; `37% → 57%` on Haiku 5.5; Opus 5.5 stayed stuck). A *quotes-only*
  rule (verbatim signal, **zero** commentary—footnote 5 notes editorializing a
  "verdict" alongside the quote broke it on Opus 5.5) let Opus 5.5 converge
  toward truth and improved Sonnet 5.5 (`58%`), but did not help **Haiku 5.5**
  (`60%`).
- **Free riding:** No clear internal cases in `>30,000` agent-to-agent
  messages. In a volunteer-dilemma sim, Sonnet 5.5 over-volunteered on a
  20-min call (`94–100%` turn-1 signups, creating duplicates) and deferred on
  a full-day course (`<3%` turn-1 signups, `60%` of 16-agent teams unstaffed
  by turn 4—mostly permission-seeking deference). A *named rotation* achieved
  `100%` exactly-one volunteer; an *alphabetical tie-break* left `70.5%`
  unstaffed until re-prompted.
- **Read with care:** Tested only on Claude 5.5 models in controlled
  simulations (though backed by internal logs and 50k external sessions).
  Productive tension with [Unhobbling](#anthropic-unhobbling-agent-harnesses):
  removing rules helps single frontier agents, while multi-agent collectives
  still need explicit institutional rules, expiring locks, and strict
  evidence-only channels.

### LangChain: "The unreasonable effectiveness of ticketing systems for agents"

[The unreasonable effectiveness of ticketing systems for agents](https://www.langchain.com/blog/unreasonable-effectiveness-of-ticketing-systems-for-agents)
· Harrison Chase (LangChain), December 6, 2026 (read 2026-12-09) · outside ·
**argued**, **described**

- **Core thesis:** Communication is the hardest part of agent engineering;
  structured ticketing systems solve three different bottlenecks depending on
  who creates and who completes the tickets:
  1. **Human → Agent** (task scope & "done"): turns bespoke enterprise work
     into verifiable **evals/specs** and ROI hill-climbing when tasks are
     similar and independent (citing Ali Ghodsi / Databricks and Decagon).
  2. **Agent → Human** (blockers & approvals): gives proactive, always-on
     background agents an **async HITL** queue where reps review blocked
     outbound actions on a dashboard (citing LangChain's internal GTM agent).
  3. **Agent → Agent** (work breakdown): provides **durable long-horizon
     state** and subagent coordination outside any single context window
     (citing Eno Reyes / Factory's Workstreams).
- **Progressive autonomy:** Suggests teams can start Agent → Human and
  graduate into Agent → Agent once the agent learns from the first few
  human-completed tickets.
- **Read with care:** Conceptual framing with three illustrative production
  examples and no quantitative measurements (no comparison of typed ticket
  queues vs. lightweight markdown `todo.md` or chat handoffs, nor measurement
  of ticket-maintenance tax). Pairs well with
  [Anthropic's expiring `assigned` lock tags](#anthropic-the-political-economy-of-multi-agent-governance)
  and [Yegge's Beads/work-graph framing](#steve-yegge-beads-gas-town-wheelhouse-and-the-counting-house).

## Whole harnesses

### OpenAI: "Harness engineering"

[Harness engineering: leveraging Codex in an agent-first world](https://openai.com/index/harness-engineering/)
· Ryan Lopopolo, February 11, 2026 · outside · **described**

- "We tried the 'one big AGENTS.md' approach. It failed in predictable
  ways." It "crowds out the task", when everything is important nothing is,
  "it rots instantly", and a blob can't be checked by a machine.
- **The replacement:** "a short AGENTS.md (roughly 100 lines)… serves
  primarily as a map". The knowledge lives in a structured `docs/`
  directory, "treated as the system of record". "Dedicated linters and CI
  jobs validate that the knowledge base is up to date, cross-linked, and
  structured correctly."
- **The doc-gardening agent:** "A recurring 'doc-gardening' agent scans for
  stale or obsolete documentation that does not reflect the real code
  behavior and opens fix-up pull requests." A weekly day of cleaning up "AI
  slop" became "golden principles" in the repo, plus a recurring cleanup.
- **The project:** about 1M lines of code, none written by hand, and about
  1,500 PRs in 5 months from 3 to 7 engineers.
- **Read with care:** there are no before-and-after numbers for the
  AGENTS.md change, and they warn it "should not be assumed to generalize
  without similar investment".
- **For this repo:** this is 06c's finding (stale text is the failure) with
  a fix attached. It's also close to how this repo is laid out: a short
  CLAUDE.md, and the knowledge in `docs/`.

### Birgitta Böckeler: "Harness engineering for coding agent users"

[Harness engineering for coding agent users](https://martinfowler.com/articles/harness-engineering.html)
· Birgitta Böckeler (Thoughtworks), April 2, 2026, replacing a February memo
· outside · **argued**, with colleagues' experience and no numbers

- **A model of the harness** that its user builds around a coding agent:
  - **Guides** steer before the agent acts (feedforward). **Sensors** check
    after it acts, so it can correct itself (feedback). Feedback alone gives
    an agent that repeats its mistakes. Feedforward alone gives rules nobody
    checks.
  - Each can be **computational** (tests, linters, type checkers, run by
    the CPU) or **inferential** (AI review, a model as judge).
  - **"Keep quality left":** cheap checks before a commit, expensive ones
    after integration.
- **This repo's vocabulary, in her terms:**
  - a prompt line is an inferential guide
  - a before-hook or a check is a computational sensor
  - thread 2 says to make sensors computational wherever there's one right
    answer
- **On what sensors catch:** computational sensors reliably catch
  duplication, complexity and style, and model review catches some semantic
  problems "expensively and probabilistically". Behavior is "the elephant
  in the room": no sensor reliably catches a misunderstood instruction.
- **Open questions she lists:**
  - keeping guides and sensors from contradicting each other as the harness
    grows
  - whether a silent sensor means good work or weak detection
  - a coverage measure for harnesses, like mutation testing for tests
- **Her sources worth following:** Stripe's
  [Minions](#stripe-minions-stripes-one-shot-end-to-end-coding-agents)
  (pre-push linters and interleaved deterministic steps), LangChain's
  [anatomy of an agent harness](#langchain-the-anatomy-of-an-agent-harness),
  and her follow-up
  [sensors for coding agents](#birgitta-böckeler-maintainability-sensors-for-coding-agents)
  (all three now read here).

### SWE-Bench Mobile

[SWE-Bench Mobile: Can Large Language Model Agents Develop Industry-Level Mobile Applications?](https://arxiv.org/abs/2602.09540)
· Tian, Wang, Tang, Yang, Zhu, Dong, Li, Xie, Wang, You (Toronto,
Xiaohongshu, UIUC, Berkeley) · KDD '26
([ACM](https://dl.acm.org/doi/10.1145/3770855.3818488)) · outside ·
**measured**, small

- **Setup:** 50 tasks (449 tests) on a production iOS app of about 500k
  lines. There are 22 configurations of four agents (Cursor, Codex CLI,
  Claude Code, OpenCode) over several models. The grader inspects the diff,
  and the code is never compiled or run.
- "Agent design matters as much as model capability", with "up to 6×
  performance gap across agents". On Opus 4.5 that's 12% (Cursor) to 2%
  (OpenCode), which is 6 tasks vs. 1.
- **Prompt ablation** (one configuration): "comprehensive", "context rich"
  and "detailed role" prompts each dropped success from 10% to 4%. A
  "defensive programming" prompt raised the test pass rate from 19.3% to
  26.7%.
- Tasks touching 1–2 files succeeded 18% of the time, and tasks touching 7
  or more succeeded 2% of the time.
- **Read with care:**
  - Most configurations ran once. A repeated one scored 6, 8 and 6%,
    against 8% in the main table.
  - The gaps are 1–5 tasks out of 50.
  - It's led jointly with Xiaohongshu, so it isn't simply "University of
    Toronto research" as the Reddit comment put it.

### Anthropic: "Building effective agents"

[Building effective agents](https://www.anthropic.com/engineering/building-effective-agents)
· Erik S. and Barry Zhang, December 19, 2024 · **in-house** · **argued**

- Workflows are "orchestrated through predefined code paths". Agents
  "dynamically direct their own processes".
- **Five workflow shapes:** prompt chaining, routing, parallelization,
  orchestrator-workers and evaluator-optimizer.
- "Start by using LLM APIs directly", and add complexity only when it's
  needed.
- "Poka-yoke your tools": requiring absolute paths made the model use one
  "flawlessly". The authors "spent more time optimizing our tools than the
  overall prompt."

### HumanLayer: "12-Factor Agents"

[github.com/humanlayer/12-factor-agents](https://github.com/humanlayer/12-factor-agents)
· Dex Horthy, 2025 · outside · **argued**

- **The factors:**
  1. natural language to tool calls
  2. own your prompts
  3. own your context window
  4. tools are just structured outputs
  5. unify execution state and business state
  6. launch, pause and resume with simple APIs
  7. contact humans with tool calls
  8. own your control flow
  9. compact errors into the context window
  10. small, focused agents
  11. trigger from anywhere
  12. make your agent a stateless reducer
- Framework users "get to 70-80% quality bar" and then start over. Good
  agents are "mostly just software".
- **The closest in spirit to this repo's dependency stance.** Small agents
  inside a deterministic flow are composition without peers.

### Anthropic: "Effective harnesses for long-running agents"

[Effective harnesses for long-running agents](https://www.anthropic.com/engineering/effective-harnesses-for-long-running-agents)
· Justin Young, November 26, 2025 · **in-house** · **described**

- Compaction alone wasn't enough. The agent tried to do too much at once,
  or declared the job done too early.
- **How each session works:**
  - The first session writes `init.sh`, a progress file and a feature list
    in JSON (over 200 features, each `passes: false`).
  - Every later session does "only one feature at a time" and commits.
  - It's the same agent each time. Only the first user prompt differs.
- They chose JSON because "the model is less likely to inappropriately
  change or overwrite JSON files compared to Markdown." The rule against
  editing tests lives in the prompt, which this repo would turn into a
  check.
- **For this repo:** this is close to Phase 2's feature map.

### Mario Zechner: pi

[What I learned building an opinionated and minimal coding agent](https://www.mariozechner.at/posts/2025-11-30-pi-coding-agent/)
· November 30, 2025 · plus [`earendil-works/pi`](https://github.com/earendil-works/pi)
read first-hand at `b64d80094` on 2026-11-30 · outside · **argued** (2025
post; benchmark scores only in images) and **described** (2026 codebase; full
analysis in [notes/pi-harness.md](../notes/pi-harness.md))

- **What still holds at `b64d80094`:** Four default tools (`read`, `bash`,
  `edit`, `write`), a tiny default system prompt, no built-in permission
  prompts ("YOLO mode", delegating isolation to Gondolin, Docker Sandboxes, or
  OpenShell), and no built-in plan mode, subagents, or to-dos (those live in
  `examples/extensions/`).
- **What changed since the November 2025 post:**
  - **MCP is now built-in** (`packages/mcp`), solved via background connect +
    deferred **`codemode`** exposure (`packages/codemode`, QuickJS transitioning
    to `earendil-works/djs`) so MCP tools don't bloat or mutate the prompt
    prefix. `codemode` also exposes BM25 `searchTools()`, branch-scoped
    `store()`/`load()`, and non-LLM classifier/image models (`models.classify()`).
  - **Cache-preserving prompt & tool deltas:** `SystemPromptSections` diffs
    and `toolsAdded`/`toolsRemoved` append mid-conversation `SystemMessage`s
    instead of editing the initial prefix (`agent-loop.ts`, `system-prompt.ts`).
  - **Cross-provider quirks (`packages/ai`):** `transformMessages()` drops
    cross-model thinking blocks, normalizes OpenAI 450-char tool IDs for
    Anthropic's 64-char regex, and splits images out of Anthropic error tool
    results; `strict-tool-limits.ts` tracks Claude's 20-strict-tool /
    16-optional-or-union-param grammar caps per session so retries don't flip
    strict mode and bust the cache.
  - **Virtual models & cache warming:** per-request routing (`docs/virtual-models.md`,
    `jev-router.ts`) plus economic 1-token cache keep-alives (`cache-warmer.ts`).
  - **Tree-structured JSONL sessions, split-span compaction, and durable
    execution** (`@earendil-works/pi-durable` on `@earendil-works/chord`).
- **Disagrees with** most of the twelve patterns, and with lesson 06's
  in-harness gates. It's the useful opposite pole—and its 2026 codebase shows
  which features stayed out of core vs. which moved into composable packages.

### Dietrich Gebert: Ponytail

[ponytail](https://github.com/DietrichGebert/ponytail)
(read in full: `skills/ponytail/SKILL.md`, `hooks/*.js`, `benchmarks/agentic/*.py`,
and `benchmarks/results/2026-{06-18,10-07}-agentic.md`) · pinned at `ebd8654`
(November 22, 2026), read on 2026-11-30 · outside · **measured**, on one model
with bash turned off · full analysis in
[notes/ponytail-harness.md](../notes/ponytail-harness.md)

- **About 40 lines of rules:** "The best code is the code never written."
  Take "the first option that fully works", but never cut "validation at
  trust boundaries, error handling that prevents data loss, security,
  accessibility." It **disagrees with** ETH's
  AGENTS.md result (it barely helps) and SWE-Bench Mobile's
  ("comprehensive" prompts hurt), but as short behavior rules rather than
  a repo manual, it sits closer to pi's position.
- **The benchmark:** headless Claude Code on Opus 5.5, 39 tasks with 5 runs
  per task and arm, 585 sessions, outside any git repo, with Bash off.
  Against no skill: 53% fewer lines, 26% lower cost and 41% less time, and
  on the 18 tasks with hidden checks, 87 of 90 runs passed against 86. The savings come from the
  open-ended tasks; all 8 tasks where it cost more have hidden checks.
- **Read with care:** one model, coding only, no shell. The bug-injection
  script isn't in commit `ebd8654`, so its bug-catching numbers (66%, 69%
  and 77%) can't be reproduced. A blind judge slightly preferred the longer replies written
  without the skill, and the rules were tuned on tasks the final check may
  share. The hooks only inject prompts.
- **For this repo:** 07 can borrow three methods: run sessions outside the
  repo (06c's "the environment is context too"), inject bugs to see whether
  the agent's own tests catch them, and count the tasks where a change cost
  more, not only the mean. The closing "what I skipped" line is cheap to
  test on Haiku, against asking the model to re-check its work.

### opencode

[opencode](https://github.com/anomalyco/opencode) (moved from
`sst/opencode`, and since rewritten around Effect, with the core in
`packages/core/src`) · read at `1a5b380` (the `dev` branch, 2026-11-29
UTC) on 2026-11-28 · outside · **described**, from the code. Three Claude
agents read it, a third each. The permission layers, argument repair,
caching, home memory and agents-from-code parts were added on 2026-11-29,
from the files themselves at the same commit. On 2026-12-02, an earlier
parallel read was compared with this entry at the same commit, which
added unscannable shell commands, transport and cassettes.

- **The loop** (02, 06):
  - It keeps going when one of its own tools ran, rather than reading
    `stop_reason`, and a tool starts as soon as its call arrives in the
    stream.
  - There's no step limit by default. When an agent sets one, the last
    step sends `toolChoice: "none"` and keeps the tool list, to "preserve
    the provider's cached prefix". It also adds a prompt as an assistant
    message: "CRITICAL - MAXIMUM STEPS REACHED".
  - A stop at the output limit gets a user message: "Do not apologize,
    recap, or repeat yourself. Break the remaining work into smaller
    pieces." Three in a row fail the turn.
- **Context** (05):
  - Compaction starts when the window is within 15% (at least 16K) of
    full, or when the provider rejects a request as too long. A summary is
    written in the background 60K tokens early and held until it's due,
    because "swapping it in now would rewrite the prefix and throw away the
    cache". The summary request is the whole conversation plus the prompt,
    so it reads from the cache.
  - The prompt is a template (objective, requirements, decisions, work
    state, next move, files, context), with "Preserve exact file paths,
    symbols, commands, error strings, URLs, and identifiers." The newest
    15K tokens stay as they were. Old tool results are never cleared from
    the live transcript.
  - Values that code already knows come from live state, not from the
    summary. The list of running subagents and background work is rebuilt
    when the compaction lands: "Where the summary and this list disagree,
    the list is newer." That's [StateCompact](#alexey-fateev-statecompact)'s
    point, for the values the harness owns.
  - A changed instruction file arrives as a dated system message carrying
    the diff, never as an edit to the system prompt. Sources are "Ordered
    from most to least shared across sessions so the baseline stays a
    reusable prompt-cache prefix."
  - AGENTS.md files are read from the working directory up to the project
    root, and joined. There's no rule for when two disagree: the model
    decides. An AGENTS.md next to a file the agent reads is added the
    first time it reads there.
  - **Cache breakpoints depend on the provider** (`packages/ai/src/cache-policy.ts`).
    By default they go at the last tool, the first and last system parts,
    and the end of the conversation. Gemini gets none, because it "uses
    only the last breakpoint, so a conversation-tail breakpoint writes a
    new cache every step and costs more than none". Qwen gets no tool
    breakpoint, because it "caches tools with the system prompt".
  - **Cache warming** (`plugin/warming.ts`) is off unless configured.
    After a request it pings at 90% of the cache's lifetime, for up to 30
    minutes, with "Reply with exactly: OK". It never pings during a
    request, because "a ping during a model request would compete with it,
    which stalls single-slot local models". It stops after a ping that
    wrote more than it read, which "rebuilt the cache instead of keeping
    it".
  - **Home memory** (`plugin/home-memory.ts`, behind a flag, and only in
    the user's home folder) loads nothing up front. The model is told the
    folder "persists between conversations and nothing in it is loaded
    automatically", and to keep files "small and well named so grep finds
    them". Once a day an unattended session ("Nobody is watching; don't ask
    questions") reads the day's conversations, updates the memory, and can
    "turn recurring workflows into skills", which "load automatically". Its
    limit, "Work only inside" the folder, is a prompt line in this file.
    That's the opposite of
    [claude-memory-bridge](#alexey-fateev-claude-memory-bridge)'s hard
    limits, and it feeds text from past conversations into instructions
    that load in later ones, which is 06g's problem made permanent.
- **Tools** (04):
  - Most tools sit behind one `execute` tool. The model writes a short
    JavaScript program that calls them, from a catalog capped at about 2K
    tokens, with a `search(...)` for the rest: "Do not guess tool names."
    The program runs in a small interpreter for a subset of JavaScript
    (psychoscript), not a sandbox: "Rather than trying to sandbox
    arbitrary JavaScript, CodeMode only runs the language features we
    implement."
  - The edit tool depends on the model: "GPT-5+ edits with patch; every
    other model edits with edit and write". A grammar constrains the patch
    tool's output.
  - Edit errors say what to try: "It must match exactly, including
    whitespace and indentation", then either "newString is already in the
    file, so this edit may already be applied" or the 12 closest lines.
    That's 04b's helpful errors.
  - Some slips are repaired before a tool runs (`plugin/tool-input-repair.ts`),
    but only when the schema allows one reading: `'{"limit":"20"}'`
    becomes `{ limit: 20 }`, and a `null` placeholder is dropped. Those
    repairs are silent, so the model isn't told. A call to `bash`, a name
    "models carry over from other harnesses", runs as `shell` when no tool
    has that name, and then the result starts with a `<tool-repair>` note.
    It goes first, "so it survives when a long result is cut at the tool
    output limit."
  - Every tool result is cut at 2,000 lines or 50 KB. The full output is
    saved to a file for 7 days, and the model gets the path. A read keeps
    the head, and shell keeps the tail.
- **Control** (06):
  - Permissions are allow, ask and deny rules, combined in three ways
    (`permission/policy.ts`):
    - `override` layers, where the last match wins: defaults, then the
      agent's rules, then the session's.
    - `restrict`, a deny that "cannot be undone by `override` or
      `fallback`". At this commit, code search finds it only in tests.
    - `fallback` layers, such as saved approvals, which only settle an
      `ask` and never change a `deny` or an `allow`.

    Rules on file paths ignore case on macOS, where "`.OPENCODE/x` opens
    `.opencode/x`", and on Windows paths whatever the server runs on.
  - Each subcommand of a shell command is checked, including inside
    `$(...)`, backticks and subshells, by a hand-written scanner, and the
    results combine as deny > ask > allow. A command it can't scan
    (`shell/permissions.ts`) is refused when any shell rule denies,
    because "A deny pattern can't be matched against subcommands the
    scanner couldn't find". The error tells the model to "rewrite it
    without eval or other dynamic execution". With no deny rule, it's
    asked as one string plus any directory (`external_directory: *`), and
    the approval is never saved as a pattern.
    One reader found nothing that scans inside `eval '…'` or `sh -c '…'`
    (from reading, not tested). A second read on 2026-12-02 agrees: on
    its own, `eval` is a plain command name (`shell/scan.ts`). It makes a
    command unscannable only together with a variable that the same
    command sets and then expands.
  - The defaults allow everything except `.env` files. That's a prototype
    setting, in 06f's terms.
  - Plan mode denies the edit tool outside a plan folder, and says the rest
    in a prompt. Shell isn't denied, so a write through shell is held back
    by the prompt alone. The explore subagent's "Shell commands MUST be
    read-only" works the same way.
  - Leaving plan mode can't take the plan prompt back out of the
    history, so it appends a notice instead: "Any Plan mode instructions
    from earlier in this conversation are no longer active." That's
    append-only history in practice, and it's the override 06c's stale
    sentence never got.
  - "Always allow" saves a prefix: approving `rm -rf x` saves `rm *`.
  - A decline with a message reaches the model as a failed tool call
    carrying the feedback, "so the leaf can turn it into ToolFailure and
    the model continues". A bare decline is passed around the tool's own
    error handling on purpose, so it never becomes "model-facing tool
    output", and it ends the call as an error.
  - After a crash, a turn resumes with "Continue from where you left off
    without repeating completed work", and the code says plainly:
    "Recovery is at-least-once: local coordination prevents concurrent
    drains, not repeated external side effects after a crash." Undo is a
    shadow git repo, for files only.
  - Nothing marks a fetched web page as untrusted. The system prompt says
    `<system-update>` blocks "are harness instructions", and a reader found
    nothing that escapes that tag in fetched content (from reading, not
    tested).
- **The `/goal` judge** (07): each time the session would go idle, the
  session's model judges the goal in a side call that isn't saved. "The
  assistant claiming the goal is met is not evidence." "When in doubt,
  answer "continue"." A "continue" sends the next step back as a message.
  Three stalls (the same reason twice, or no tool used since) pause the
  goal, and it stops after 50 rounds.
- **Subagents** (09): they always run in the background, with fresh
  context and a depth limit of 1 by default. The parent gets only the
  child's last message, not its trace, which is the opposite of
  Cognition's "share full agent traces". `general` subagents can write in
  parallel, and the docs warn they "can overwrite each other".
- **Agents from code** (09, behind a flag; `tool/plugin/codemode-agents.md`):
  a Code Mode program can call `agent(prompt)`, a full subagent with
  tools, and `llm(prompt)`, "One model call: no tools, no conversation
  history", at low effort by default.
  - Either one can take a JSON Schema, and the model is given "the exact
    problems to fix until it does" match.
  - At most 16 agents and 32 `llm()` calls run at once, and 100 and 500 in
    all.
  - "Start agents only when the user asked for parallel agents, multi-agent
    work or a workflow."
  - Its advice for review: "Fan out, then verify. Finders return
    candidates; independent agents try to disprove each one; keep what
    survives. Verifiers that try to refute catch more than ones that
    confirm." It gives no evidence for that last line.
- **Off Claude** (08):
  - GPT models get their own system prompt in place of the base one.
    Claude's whole addition is two lines about comment density.
  - Mid-conversation system messages go to Claude 5 natively, and
    elsewhere, Ollama included, become escaped `<system-update>` user
    text.
  - Reasoning replays only on the model that wrote it ("model-scoped proof
    of generation"). Tools go out with `strict: false`, tool IDs are
    rewritten, and Mistral gets an assistant "Done." after tool results.
  - Ollama models are found through `/api/tags` and `/api/show`, which give
    each one's tool support and context length.
  - It can also drive Claude Code itself as a model, through the Agent SDK,
    with opencode's tools behind an MCP server.
- **Tests without a model** (03): a scripted `TestLLM`, much like
  `kit/anthropic/fakes.ts`. There's also an HTTP recorder whose cassettes
  "fail instead of recording" in CI, with "intentionally no public
  overwrite mode". That's this repo's golden-trace rule, in code.
  Provider tests replay those cassettes by default, with no API keys,
  and the guide says to "Re-record only the cassette you are changing"
  (`packages/ai/AGENTS.md`).
- **Transport** (03, 08; `packages/ai/AGENTS.md`): its own package, with
  the same split as [dependency-layers.md](dependency-layers.md): "Auth,
  permissions, plugins, and orchestration belong in Core.
  `ai.stream`/`ai.generate` run exactly one model call." Unknown provider
  events and values "must not fail a request". All HTTP goes through one
  executor, and lint rejects `fetch` anywhere else, so a recorder or a
  fake hooks in at one place.
- **Read with care:** it's a large codebase that changes daily, read at
  one commit, three agents a third each. Some "not found" checks used
  GitHub's code search, which indexes the default branch, not this
  commit. It's a coding agent with a person watching, and nothing here is
  measured.
- **For this repo:**
  - 08: the kit relies on mid-conversation `role: "system"` messages, and
    opencode turns them into user text on every route but Anthropic's.
    Checked on 2026-11-29: Ollama keeps them as system messages, and then
    each model's renderer keeps, moves or drops them (the
    [lab map's providers section](lab.md#providers) has the details).
  - 07's tool-count eval: code mode is a fourth way to load tools, next to
    all up front, deferred and masked.
  - 06: plan mode leaves the shell open, which is 06a's string-gate
    problem made worse, since there's no gate at all.
  - 06d: the resume note is the fresh restart that 06d found re-sends
    effects, and opencode's own comment says so.
  - 05d: the background summary is a cheaper version of 05d's `summary`
    strategy, held until it's due so the cache survives. Measure it with
    05b's readings.
  - 04b: a bad argument now has three answers to compare. A helpful error
    (04b), a silent repair (opencode), or a scored illegal move (Evalatro).
    Count repeated slips under each, on Haiku and on a local model.
  - 08: if Ollama here serves one request at a time (check
    `OLLAMA_NUM_PARALLEL`), that's the case warming waits for. If 08 warms
    a cache, it shouldn't ping during a request.
  - 06g: home memory turns past conversations into skills that load on
    their own. Untrusted text that becomes standing instructions is the
    injection that outlives the session.
  - 07: "refute, don't confirm" is a cheap comparison for "who checks the
    work at the end": the same verifier, told to disprove or to confirm,
    on findings with a known answer key.

### earendil-works: pi-review

[pi-review](https://github.com/earendil-works/pi-review) (`review.ts`,
1,636 lines, MIT) · read at `f1de050` (July 19, 2026) on 2026-11-30 ·
outside · **described**, from the code (zero tests, zero benchmarks) ·
full analysis in [notes/pi-review-harness.md](../notes/pi-review-harness.md)

- **Review on a fresh branch, merged back by a human:** a one-file
  [pi](#mario-zechner-pi) extension adapted from Codex's review prompt.
  `/review` can restart from the session's first message, giving the
  reviewer a clean context without a subagent but losing cache reuse.
  `/end-review` lets a person return, summarize, or queue the fixes, and
  nothing re-reviews automatically.
- **Read with care:** the list of callouts for a human reviewer is written
  twice and has drifted (8 items against 6), so two drop out on handoff.
  `/review pr` checks out the untrusted PR before loading a guidelines
  file from disk and putting PR metadata in the prompt, for an agent with
  full write access, and "Do not generate a full
  PR fix" is only a prompt rule.
- **Agrees with** [pi](#mario-zechner-pi) on tiny base overhead and no
  opaque subagents. **Adds a fourth option** beside self-check
  ([mirai-s-ada](#cary-palmer-mirai-s-ada), [opencode](#opencode)'s
  `/goal`), subagent reviewers ([Quorum](#alexey-fateev-quorum)) and code
  checks (`06b`): in-tree root branching with a human-gated summary.
- **For this repo:** 07 and 09 can compare root-branched review against
  leaf-forked review (cache hit, shared rationale), and raw findings
  against a summarized handoff. For 06f and 06g, it's a live example of
  prose-list drift and of prompt injection on PR checkout.

### earendil-works: pi-review-loop

[pi-review-loop](https://github.com/earendil-works/pi-review-loop)
(`src/*.ts`, `web/src/app.ts`, `test/core.test.ts`, MIT, Mario Zechner) ·
read at `3822e12` (July 27, 2026) on 2026-11-30 · outside ·
**described**, from the code (4 unit/integration tests, zero LLM evals) ·
full analysis in
[notes/pi-review-loop-harness.md](../notes/pi-review-loop-harness.md)

- **Human diff review in steps:** a [pi](#mario-zechner-pi) extension with
  one command, no tools and no prompt tokens. Each review saves a
  checkpoint in the session, and a viewer shows what changed on disk since
  then, whoever changed it, so it needs no tool parsing (06a/06e). Comments
  become a numbered `path:line` list pasted into pi's editor, never
  auto-sent.
- **Read with care:** it works after the fact, so it fits reversible local
  edits, not irreversible side effects (emails, refunds, deploys). A
  comment on the reviewed side points at a snapshot the agent can't fetch,
  and unsent drafts and mode switches have rough edges.
- **Expands the control & snapshot tradeoffs:** it sits between per-call
  approval prompts (93% approval fatigue in
  [auto mode](#anthropic-claude-code-auto-mode)) and single end-of-run
  checks (`06b`), and its session-entry snapshots sit beside
  [opencode](#opencode)'s shadow git repo.
- **For this repo:** a 06f follow-up can compare per-write approval, one
  end-of-run review and checkpointed review on interruptions and caught
  defects. 07 can test bare `path:line` feedback against prose and quoted
  hunks, including drifted lines. For Phase 3's step 4, the checkpoint
  entries can log human corrections to mine into deterministic checks.

### Google: Gemini CLI

[gemini-cli](https://github.com/google-gemini/gemini-cli) (TypeScript,
Apache-2.0) · read first-hand at `60f8082` (November 25, 2026) on 2026-11-30 ·
outside · **described**, from code, TOML policies, tests, and behavioral eval
specs (no live runs or committed pass-rate tables) · full analysis in
[notes/gemini-cli-harness.md](../notes/gemini-cli-harness.md)

- **Tiered policies and a hard Plan Mode:** TOML rules from five tiers,
  default up to admin, are ranked by number, and the first match wins. Plan
  Mode denies every tool except read-only ones and writes to plan `.md`
  files. Tools that are always denied leave the model's tool list, which
  costs prompt-cache hits when the mode switches.
- **Context in layers:** memory comes from four scopes, and a
  subdirectory's `GEMINI.md` joins a file tool's output the first time the
  agent reaches it. Context shrinks in stages, from spilling tool output to
  disk up to an LLM summary. Loops are caught by hashes first, then by an
  LLM judge.
- **Read with care:** comments put "Always Allow" at a different priority
  than the code does. Which memory scope wins a conflict is only a prompt
  rule, and it leaves one scope out. The opt-in safety checker allows
  every call when it fails to generate its policy.

### Vercel Academy: "Build Your Own AI Coding Agent Harness"

[Build Your Own AI Coding Agent Harness](https://vercel.com/academy/build-ai-agent-harness)
(`TeensyCode`, 38 lessons across 11 modules, TypeScript / Bun / AI SDK v7) ·
fetched and read all 38 lessons first-hand on 2026-11-30 (all lessons publicly
accessible without auth or paywall) · outside · **described** / **argued** (no
automated tests or measured evals; illustrative token/cost tables only) · full
analysis in [notes/vercel-harness-course.md](../notes/vercel-harness-course.md)

- **A course that builds a coding agent:** seven tools (read, grep, bash, a
  subagent router, ask-user, todo and load-skill), with output caps on
  read, grep, bash and load-skill.
  Write and edit tools are mentioned but never built. Each tool description
  states its negatives twice to counter "bash gravity", an open contrast
  with `07e`/`07i`'s narrow-only toolset results.
- **Control and context:** a prefix allowlist gates bash, approval modes
  pass narrowed trust to subagents, and two sandbox backends, plus cloud
  VMs described only in concept, share one interface. Each step prunes old tool results and marks the first and last
  messages for caching.
- **Read with care:** the allowlist misses 4 of `06a`'s 10 write cases and
  shell chains, while blocking 3 of its 5 reads. Pruning on every step keeps
  the base prefix cached but busts the cache after it each time. Verification is a prompt rule only,
  and several modules are conceptual.

### poteto: noodle

[noodle](https://github.com/poteto/noodle) (Go 1.25: 198 production `.go` files,
125 `*_test.go` files + embedded React/TS UI + `.agents/skills/`) · read
first-hand at `82d2921` (March 19, 2026) on 2026-11-30 · outside ·
**described**, from code, skills, hooks, and offline tests (no live LLM runs) ·
full analysis in [notes/noodle-harness.md](../notes/noodle-harness.md)

- **Replication:** [replications/noodle](../replications/noodle/README.md) re-creates
  the `control.ndjson` control plane and PID adoption. Lesson 10d ran it.
- **LLM schedules, Go advances:** a `schedule` skill stages the next work,
  and Go validates and promotes it. From there Go moves each order through
  execute, quality and reflect with no LLM in between, and sends failures
  back to the scheduler instead of retrying them.
- **Isolation and recovery:** `claude` and `codex` run with approvals
  bypassed, each in its own git worktree, and merges go through one queue.
  In `supervised` mode a finished diff waits for a person. On restart the
  orchestrator adopts workers that are still alive.
- **Read with care:** at `82d2921`, `manual` mode and mode epochs are
  unit-tested but never called by the loop, parallel stage groups exist only
  in the schema and docs,
  and stuck detection is always off. A failed rebase aborts before it checks
  for conflicts. Bypassed approvals leave side effects outside git unguarded.

### poteto: verification-skill-example

[verification-skill-example](https://github.com/poteto/verification-skill-example)
(37 Markdown files, fictionalized companion sample to Lauren Tan's
[talk](#lauren-tan-poteto-all-code-is-slop-except-mine)) · read in full at
`d5abe70` (July 30, 2026) on 2026-11-30 · outside · **described** (CLI driver
`control-atlas.mjs` intentionally omitted; zero executable code or tests) · full
analysis in
[notes/verification-skill-example-harness.md](../notes/verification-skill-example-harness.md)

- **Scoped Markdown behavior map:** one short file per feature, each with
  the same four sections (sub-features, how a user gets to it, how to drive
  it, gotchas), so an agent opens only the one or two files a diff touches
  instead of a whole wiki.
- **Anti-proxy proof bar:** the skill refuses to drive the app from a linked
  checkout without `--checkout`, requires a freshness check first, allows
  `eval` only to inspect state after acting, and makes the agent report each
  skipped path with its blocker and the closest real path it covered.
- **Read with care:** nothing checks the four-section contract or the
  index, and the sample's index already disagrees with a feature doc on a
  file name. Apart from `--checkout` and `doctor`, the
  proof bar is prose only.

### poteto: brainmaxxing

[brainmaxxing](https://github.com/poteto/brainmaxxing) (35 text files: Obsidian
`brain/` vault, 16 starter principles, 6 skills, 2 shell hooks, 1 Python
extractor) · read in full at `ec4d8e4` (February 27, 2026) on 2026-11-30 ·
outside · **described** (zero tests or measurements) · full analysis in
[notes/brainmaxxing-harness.md](../notes/brainmaxxing-harness.md)

- **Three-cadence learning loop:** `/reflect` writes brain notes at the end
  of a session, after checking whether a structural fix fits better.
  `/ruminate` mines past transcripts with 2–10 parallel subagents.
  `/meditate` has read-only subagents audit `brain/`, `CLAUDE.md` and
  `MEMORY.md` against the code, then applies its edits for review in git.
- **Contrast with [`claude-memory-bridge`](#alexey-fateev-claude-memory-bridge):**
  trades deterministic code pre-scans, backups and conservative retention
  for aggressive LLM-audited pruning across three overlapping memory stores.
- **Read with care:** at `ec4d8e4` the index hook matches tool names, not
  paths, so edits don't trigger it. The index script drops one file and
  lists another twice, the transcript extractor drops tool blocks and short
  corrections, and skills contradict each other. No eval gate runs before
  `/meditate` edits skills.

### poteto: how

[how](https://github.com/poteto/how) (8 files: Cursor plugin + `SKILL.md` + 4
prompt/rubric references) · read in full at `b1ef429` (April 14, 2026) on
2026-11-30 · outside · **described** (zero code, tests, or measurements) · full
analysis in [notes/how-harness.md](../notes/how-harness.md)

- **Complexity-gated read-only fan-out:** a simple question gets one
  read-only explainer. A complex one gets 2–4 parallel read-only explorers
  that return fixed sections, then a synthesizer that can still read the
  code to settle contradictions between them.
- **Explain first, then a 3-model critique:** after the explanation, three
  read-only critics from different model families apply a 6-lens rubric,
  where an empty critique is a valid outcome. A lead sorts their findings
  into act on, consider, noted and dismissed instead of voting.
- **Read with care:** a critique can run up to 8 subagents with no turn or
  token budget, and the model IDs are hardcoded for Cursor. Nothing verifies
  citations deterministically. Critics see the explanation first, which can anchor them, and
  guessing before exploring wastes work on ambiguous questions.

### stablyai: orca

[orca](https://github.com/stablyai/orca) (TypeScript / Electron / Node.js `orcad`
+ Rust `orca-sidecar` + `orca` CLI) · read first-hand at `4821bdf7` (November
30, 2026) on 2026-11-30 · outside · **described** (from code & docs) and
**measured** (internal socket-handover probes: 0 gaps in ~14,500 probes; opt-in
live bot-orchestration eval suite with 95% Wilson CIs, scores not committed) ·
full analysis in [notes/orca-harness.md](../notes/orca-harness.md)

- **Replication:** [replications/orca](../replications/orca/README.md) re-creates the
  Dispatch / Mailbox and pane authority. Lesson 10d ran it.
- **Worktree-per-agent meta-harness:** wraps 20+ coding CLIs, each task in
  its own git worktree, coordinated by a SQLite engine of runs, task graphs,
  dispatches and mailboxes. It refuses stale bases, stops after repeated
  failures, caps nesting, and only the owning pane can complete a task.
- **Durable processes:** a terminal daemon outside the UI survives quits and
  updates by handing its socket over atomically (0 gaps in ~14,500 probes),
  and idle sessions hibernate and resume.
- **Read with care:** there's no automated semantic merge
  (`merge_ready` does nothing). The pre-tool
  hook can block only on Claude Code on POSIX, and it fails open after 6s;
  every other CLI is only observed.

### NVIDIA: auto-ontology

[auto-ontology](https://github.com/NVIDIA/auto-ontology) (Python / FastAPI /
FastMCP / Next.js / PostgreSQL 17 + `pgvector` + `pg_trgm`, Apache-2.0) · read
first-hand at `a00a390` (November 30, 2026) on 2026-11-30 · outside ·
**described** (code, guardrails, 193 test files; BEAVER/BIRD-Interact `#1`
claims run in separate `NVIDIA/auto-ontology-eval`) and **measured** (NVSkills
15-task skill-uplift benchmark in `BENCHMARK.md`, BEAM observation-cap ablation
`8k` → `0.828` vs. `24k` → `0.868`) · full analysis in
[notes/auto-ontology-harness.md](../notes/auto-ontology-harness.md)

- **Look up before you query, enforced in code:** the text-to-SQL agent
  starts with no schema, and its plain-Python loop rejects any SQL that
  uses a table `retrieve` hasn't returned. Outside agents get 9 read-only
  tools out of 87 routes, with no raw schema browser.
- **Guardrails that reject once:** a suspicious answer (a join that fans
  out, or an empty result) is sent back once with evidence, and the same
  SQL passes on resubmit. Both checks are off by default.
- **Read with care:** one scoring function always returns `0.0`, a known
  bug kept on purpose. Placeholder terms permanently block incremental
  recompilation, a
  pass every 24h overwrites manual join settings, and certification flags
  have no effect on retrieval.

### cwe6279: ARML 2.1

[arml](https://github.com/cwe6279/arml) (v2.1.0, Python, zero runtime deps, MIT)
· read first-hand at `bedb36a` (November 28, 2026) on 2026-11-30 · outside ·
**measured** (Arms 1–2 on llama.cpp: 4 local models × 2 thinking settings × 26
tasks × 3 runs; Arm 3 fine-tuned model not yet benchmarked), **described**
(field incidents in `lessons/lessons.json`), and **argued** · full analysis in
[notes/arml-harness.md](../notes/arml-harness.md)

- **Plain-text markup instead of native tool calling:** it frees tool
  calls from each server's chat template. Gemma 4 E4B with thinking off
  scored **75/78** with ARML against 45/78 native, which gave
  36 empty replies. Qwen3-8B scored 78/78 against 70/78, though 38 of 78 had format
  errors. Runtime repairs bad JSON, but the training log is linted strictly.
- **Logs and rules:** each turn is logged in a compact, outcome-annotated
  format for pooling across harnesses and distilling a small model, giving
  up wire-level replay. Every prompt rule must cite a real incident or sit
  on probation, and a test enforces it.
- **Read with care:** Arm 3 is unmeasured, a closing-tag collision (`L17`)
  is still open, only one tool runs per turn, and redaction is partial
  (`L19`).

### Will Deaver (owl-fleet): LabyrinthBench

[labyrinth-bench](https://github.com/owl-fleet/labyrinth-bench) (Python, MIT) ·
read first-hand at `05501b4` (November 25, 2026) on 2026-11-30 · outside ·
**measured** (pre-registered multi-model cohorts n=6–12/arm, replay-verifiable
traces, 200-run null control) and **described** (two-lane leaderboard in
`METHODOLOGY.md`) · full analysis in
[notes/labyrinth-bench-harness.md](../notes/labyrinth-bench-harness.md)

- **Graded by code, with traps:** one corridor tests retention (`nav-3`)
  and one tests values that change (`rev-2`). Value collisions, decoys and
  values that change back let code name the cause of every wrong answer,
  with no LLM judge.
- **Wiping context each turn helps most models, not all:** a curated
  overlay (`W+R+M`) lifted 7 of 9 local models below the ceiling by 5 or more gates
  on `nav-3`. It hurt others (`llama3.3:70b` 15→9, `gemma4:31b` 83%→0%
  exits) when it dropped feedback they needed, and for `llama3.3:70b` an
  ordered log of commits and outcomes brought it back (9→17.5), where a pad
  of failures alone only cut its repeats.
- **A hard gate beats a prompt rule:** on `rev-2` with `qwen3:14b`, telling
  the model to observe first moved median depth from 4.5 to 5.5, with 30/30
  guesses. A 5-line interceptor reached 21–28 with
  no guesses, though it sometimes killed a run.
- **Read with care:** small samples (6–12 per arm), one or two corridor
  tests, a replay-check gap on some arms, and it documents Ollama's `/v1`
  silently dropping `num_ctx`.

### earendil-works: pi-claude-code

[pi-claude-code](https://github.com/earendil-works/pi-claude-code) (TypeScript,
MIT) · read in full (27 files, 9 test files / 1,846 lines) at `d5b5e04`
(November 5, 2026) on 2026-11-30 · outside · **described**, from code and
fake-CLI/loopback-HTTP unit tests (no live benchmarks) · full analysis in
[notes/pi-claude-code-harness.md](../notes/pi-claude-code-harness.md)

- **CLI as a thin transport:** wraps `claude -p` so that Pi, not Claude
  Code, runs the tools. An inert MCP server denies every tool call, and a
  loopback relay allows one upstream request per turn and keeps the raw
  stream, signed thinking included.
- **Owning history and the cache:** at `d5b5e04` it rebuilds each user
  message from Pi's own blocks, which strips Claude Code's injected
  `<system-reminder>` blocks. It also keeps the first system message stable,
  caps cache breakpoints at four, and guards against overage billing.
- **Read with care:** every tool call ends the warm process, so the next
  turn replays cold. `oneOf`/`allOf`/`anyOf` schemas are stripped, and the
  May 2026 subscription billing policy remains a risk.

### earendil-works: absurd

[absurd](https://github.com/earendil-works/absurd) (PL/pgSQL + TS/Python/Go
SDKs + Go/SolidJS `habitat` UI, Apache-2.0) · read first-hand at `eb36273`
(November 8, 2026) on 2026-11-30 · outside · **described**, from code & ~9,237
lines of Postgres/SDK tests (no throughput benchmarks) · full analysis in
[notes/absurd-harness.md](../notes/absurd-harness.md)

- **Postgres-only durable execution:** each queue keeps its tasks, runs,
  checkpoints and events in its own tables. Workers claim runs with
  `FOR UPDATE SKIP LOCKED`, and a run whose lease has expired is fenced off
  when it next writes.
- **Read with care:** runs can still overlap across a lease expiry or a
  renamed step, so effects still need external idempotency keys, as `06d`
  found. The docs call the `habitat` UI read-only, but its server mounts an
  unauthenticated retry endpoint.

### earendil-works: pi-durable-cloudflare

[pi-durable-cloudflare](https://github.com/earendil-works/pi-durable-cloudflare)
(TypeScript, Cloudflare Durable Objects SQLite + React 19, MIT) · read in full
at `b68bf92` (November 10, 2026) on 2026-11-30 · outside · **described**, from
code & 11 Miniflare/Vitest tests · full analysis in
[notes/pi-durable-cloudflare-harness.md](../notes/pi-durable-cloudflare-harness.md)

- **Replication:** [replications/pi-durable-cloudflare](../replications/pi-durable-cloudflare/README.md)
  re-creates the session's alarm ordering, receipts and intents. Lesson 10c ran it.
- **Single-writer actor on embedded SQLite:** each session is one Durable
  Object. Sleeps and 60s heartbeats share its one alarm, armed before work
  is admitted, and an internal intent commits with its effect in one
  SQLite transaction, so a crash can't split them.
- **Crash-idempotent subagents:** `search_history` keys each child
  conversation by owner task and a deterministic request ID, and keeps
  subagent and search turns out of the corpus so search can't cite itself.
- **Read with care:** it's a demo, with no auth or rate limiting. Recurrence
  stops if the model forgets to call `schedule`, and the recovery test
  checks a resume to `"unanswered"`, not to `"done"`.

### dmmulroy: anti-slop

[anti-slop](https://github.com/dmmulroy/anti-slop) (`oxlint-plugin-anti-slop`,
TypeScript, MIT) · read in full (all 97 files, 24 test files) at `63dbb09`
(November 20, 2026) on 2026-11-30 · outside · **described** / **argued** (no
agent-run benchmarks) · full analysis in
[notes/anti-slop-harness.md](../notes/anti-slop-harness.md)

- **Fast lint rules that teach:** 18 general and 5 opt-in Effect rules for
  Oxlint, reading only the syntax tree. Messages explain the why, semantic
  rules never autofix, and `// SAFETY: <reason>` lets an exception through.
- **The author now recommends**
  [`cloudflare/oxlint-config`](https://github.com/cloudflare/oxlint-config)
  over `anti-slop` (commit `63dbb09`), because Cloudflare and the Vite
  team adopted most of its rules and maintain them upstream.
- **Read with care:** it misses cross-file problems on purpose, `// SAFETY:`
  only checks syntax (an agent can rubber-stamp it), and test depth is
  uneven.

### Anthropic: "Harness design for long-running application development"

[Harness design for long-running application development](https://www.anthropic.com/research/harness-design-long-running-apps)
(originally listed under `/engineering/harness-design-long-running-apps`) ·
Prithvi Rajasekaran (Anthropic Labs), March 24, 2026 (fetched 2026-11-30) ·
**in-house** · **described** (single-run qualitative case studies with wall-
clock duration and dollar costs on two showcase apps—a 2D retro game maker
on Opus 4.5 and a browser Web Audio DAW on Opus 4.6—plus qualitative
frontend design loops; no multi-run benchmark table)

- **Context resets vs. compaction ("context anxiety"):** Compares in-place
  compaction (preserves continuity, but "doesn't give the agent a clean
  slate, which means context anxiety can still persist") against full
  context resets + structured handoff artifacts (clean slate, at extra
  orchestration/token/latency cost). Model-dependent shift: Sonnet 4.5
  needed context resets, whereas "Opus 4.5 largely removed that behavior on
  its own, so I was able to drop context resets from this harness entirely"
  in favor of one session with auto-compaction.
- **GAN-inspired generator / evaluator separation:** "When asked to evaluate
  work they've produced, agents tend to respond by confidently praising the
  work—even when, to a human observer, the quality is obviously mediocre."
  Separating generator and evaluator doesn't fix leniency automatically,
  "But tuning a standalone evaluator to be skeptical turns out to be far
  more tractable than making a generator critical of its own work."
- **V1 three-agent harness (Opus 4.5, 2D retro game maker):** Planner (1–4
  sentence prompt → 16 features / 10 sprints, intentionally high-level so
  early spec errors don't cascade) + Generator + Playwright-MCP Evaluator
  negotiating file-based **sprint contracts** before each sprint (e.g., 27
  testable criteria in Sprint 3; caught an untriggered `fillRectangle`, a
  delete-key bug in the level editor, and a FastAPI route-ordering 422).
  Solo run: **20 min / $9** (broken runtime input wiring); full harness:
  **6 hr / $200** (>20× cost, playable game, though still had platform-
  overlap physics and an unjumpable AI-generated wall).
- **V2 one-component-at-a-time ablation (Opus 4.6, browser DAW):** "every
  component in a harness encodes an assumption about what the model can't do
  on its own, and those assumptions are worth stress testing, both because
  they may be incorrect, and because they can quickly go stale as models
  improve." Radical cuts hid what was load-bearing; removing one component
  at a time on Opus 4.6 dropped the sprint construct and per-sprint
  contracts, kept the planner (without it, the generator under-scoped), and
  moved the evaluator to end-of-build QA passes (**3 hr 50 min / $124.70**;
  QA caught stubbed clips/synth/recording). Conditional rule: "the evaluator
  is not a fixed yes-or-no decision. It is worth the cost when the task sits
  beyond what the current model does reliably solo."
- **Read with care:**
  - `n = 1` qualitative showcase runs; V1→V2 changed model (Opus 4.5 → 4.6),
    harness (dropped sprints), and app (game maker → DAW) simultaneously,
    with no solo Opus 4.6 DAW baseline.
  - Hidden tuning cost: "Out of the box, Claude is a poor QA agent" (would
    spot bugs and talk itself into approving anyway) and needed multiple
    log-reading prompt-tuning rounds; modality gaps remained ("Claude can't
    actually hear").
  - Greenfield web apps at $124–$200/run with Playwright UI visibility and
    in-house Claude Agent SDK framing.
- **Tradeoffs:** Supplies primary-source backing for the "dead weight on a
  newer model" row (`07i`, `08`). Standalone live-UI evaluators buy real bug
  detection on tasks past a model's solo frontier at >20× cost and manual QA
  prompt calibration.

### Stripe: "Minions: Stripe's one-shot, end-to-end coding agents"

[Minions: Stripe's one-shot, end-to-end coding agents](https://stripe.dev/blog/minions-stripes-one-shot-end-to-end-coding-agents)
(Part 1 of 2) · Alistair Gray (Stripe Leverage team), February 9, 2026
(fetched 2026-11-30) · outside · **described** (production architecture
overview at >1,000 merged PRs/week; no denominator, merge/revert rate, cost
per PR, or controlled ablations)

- **Scale & brownfield context:** "Over a thousand pull requests merged each
  week at Stripe are completely minion-produced, and while they're human-
  reviewed, they contain no human-written code," operating on hundreds of
  millions of lines of mostly non-Rails Ruby + Sorbet + homegrown libraries,
  triggered from Slack threads, internal docs, feature flags, or flaky-test
  tickets.
- **Pre-warmed isolated devboxes (10s spin-up):** Pre-loaded with Stripe
  code and services, isolated from production and the internet so minions
  run without human permission prompts and parallelize "without the overhead
  of something like git worktrees, which wouldn't scale at Stripe."
- **Interleaved agent loops + deterministic code (forked `goose`):** Mixes
  agent loops with deterministic git, linter, and test steps so required
  checks always run (`06b`, Thread 2).
- **Scoped rules, deterministic pre-hydration, curated MCP subsets:**
  Conditionally applies subdirectory-scoped Cursor/Claude Code rules;
  "deterministically run relevant MCP tools over likely-looking links
  before a minion run even starts, to better hydrate the context"; and gives
  minions curated subsets of Stripe's central **>400-tool** MCP hub
  (`Toolshed`).
- **Shift feedback left + hard 2-round CI cap:** Local heuristic linter runs
  in **<5 seconds** on every `git push`; selective CI over **>3 million
  tests** applies automated **autofixes** first and returns only remaining
  failures; and CI is capped at **at most two rounds** ("there are
  diminishing marginal returns for an LLM to run many rounds of a full CI
  loop").
- **Read with care:**
  - `>1,000 merged PRs/week` omits total attempted runs, merge/revert rate,
    task complexity mix, token cost, and underlying models; Part 2 defers
    deeper implementation details.
  - Relies on years of Stripe DevProd infrastructure (10s pre-warmed
    devboxes, <5s push-linters, selective 3M-test CI, autofixes, mandatory
    human PR review) that small teams or non-coding domains lack.
- **Tradeoffs:** Offers static curated tool subsets (beside dynamic tool
  search, masking, and code mode in `07h`), deterministic pre-run link
  hydration (`05a`), pre-warmed cloud devboxes (vs. `stablyai/orca`'s local
  git worktrees), and a concrete 2-round CI budget (`06d`).

### LangChain: "The Anatomy of an Agent Harness"

[The Anatomy of an Agent Harness](https://www.langchain.com/blog/the-anatomy-of-an-agent-harness)
· Vivek Trivedy (LangChain), March 10, 2026 (fetched 2026-11-30) · outside ·
**argued** and **described** (first-principles taxonomy of harness
primitives; cites a prior LangChain Terminal Bench 2.0 result secondhand
without reproducing scores or harness diffs here)

- **Harness definition & five-part inventory:** "Agent = Model + Harness… If
  you're not the model, you're the harness"—covering system prompts,
  tools/skills/MCPs, bundled infrastructure (filesystem, sandbox, browser),
  orchestration (subagents, handoffs, routing), and hooks/middleware.
- **Six derived primitives:** (1) Filesystems + Git as durable ledger and
  rollback; (2) Bash + code execution; (3) Sandboxes + pre-installed
  verification tooling (browsers, logs, screenshots, test runners); (4)
  `AGENTS.md` + web/MCP search; (5) Three anti-context-rot levers:
  compaction, **head+tail tool-output truncation with full filesystem
  spill** (compare `opencode`'s 2,000-line/50KB spill and `agy`'s middle
  truncation), and progressive-disclosure Skills; (6) Long-horizon execution
  via **Ralph Loops** (intercepting exit attempts via a hook and reinjecting
  the original prompt in a clean context window over filesystem state).
- **Model-harness co-evolution overfitting vs. task-specific harnesses:**
  Notes Codex-5.3's `apply_patch` overfitting ("training with a harness in
  the loop creates this overfitting"), yet argues a model's native harness
  isn't always best for a given task—citing Terminal Bench 2.0 (Opus 4.6 in
  Claude Code vs. other harnesses; LangChain moving Top 30 → Top 5 by
  changing only the harness).
- **Open problems (`deepagents`):** Scaling to hundreds of parallel agents
  on one codebase, agents analyzing their own traces to fix harness-level
  failure modes (`09`, Phase 3), and JIT dynamic tool/context assembly.
- **Read with care:**
  - Promotes LangChain's `deepagents` and LangSmith Deployment; the Terminal
    Bench 2.0 claim is secondhand here (no scores, task count, or diffs).
  - Treats agent-edited `AGENTS.md` as continual learning without addressing
    stale-fact poisoning (`06c`, ETH's negative delta for model-written
    `AGENTS.md`), and defaults to `bash` without gating/injection tradeoffs
    (`04c`, `06a`, `06g`).
- **Tradeoffs:** Pairs with [VS Code](#vs-code-the-coding-harness-behind-github-copilot-in-vs-code)
  on post-trained tool overfitting (`08`), and highlights head+tail file
  spill (`04d`, `05d`) and exit-hook fresh-context restarts (`06b`, Phase 2)
  as concrete harness options.

### Geoffrey Huntley: "Ralph Wiggum as a 'software engineer'"

[Ralph Wiggum as a "software engineer"](https://ghuntley.com/ralph/) ·
Geoffrey Huntley, July 14, 2025 (fetched 2026-11-30; primary post—the
previously listed Dev Interrupted Substack digest from January 13, 2026 was
a secondhand summary that misstated the loop as feeding output back into the
same context) · outside · **described** and **argued** (author's workflow
building the greenfield CURSED compiler in Rust/LLVM; no cost, loop-count,
or defect metrics)

- **Stateless outer `while` loop:** `while :; do cat PROMPT.md | claude-code ; done`
  — restarts a **fresh** process and context window on every iteration,
  doing one item per loop and persisting state only in repo files
  (`specs/*`, disposable `@fix_plan.md`, self-edited `@AGENT.md`, source,
  git). Motivation: Claude 3.7 quality "clips at the 147k-152k mark" (~170k
  usable window). Explicitly accepts the token cost: "Yes, this is wasteful
  because you're effectively burning the allocation of the specifications
  every loop and not reusing the allocation."
- **Monolithic scheduler + serialized 1-subagent validation:** Rejects
  multi-agent "microservices" ("a red hot mess"); treats the primary window
  as a scheduler fanning out parallel subagents for search/writes while
  enforcing **only 1 subagent for build/test validation** to avoid
  concurrent backpressure contention.
- **Backpressure vs. wheel speed, test-intent docstrings, disposable plan:**
  Compiler/type-checker/test backpressure rejects bad edits (warns dynamic
  languages need static analyzers like `dialyzer`/`pyrefly` "or you will run
  into a bonfire of outcomes"), balanced against slow compiler turn times.
  Requires **test-intent docstrings** explaining why each test exists so
  stateless future loops can judge whether a failing test is still valid,
  and routinely throws out and regenerates `@fix_plan.md` by switching to a
  planning prompt.
- **Explicit greenfield-only boundary & recovery:** Warns "There's no way in
  heck would I use Ralph in an existing code base… works best as a technique
  for bootstrapping Greenfield, with the expectation you'll get 90% done."
  Notes waking up to broken builds requiring `git reset --hard` or feeding a
  giant compiler dump to Gemini for a recovery plan.
- **Read with care:**
  - Zero measurements for CURSED (the only dollar number, $297 vs. $50k, is
    an unverified secondhand iMessage screenshot); CURSED itself is noted as
    unfinished and "full of garbage, temporary files, and binaries".
  - Prompt-sprawl contradiction: despite preaching "one item per loop", the
    included CURSED build prompt asks for "the most important 10 things" and
    accumulates 20+ numbered rules (`999` through `999999999999999999999999999999`)
    without ablation; also had to add a rule forbidding Ralph from writing
    status reports into `@AGENT.md` (echoing `05e`).
  - Argues against human-legible maintainability, directly clashing with
    [Böckeler (sensors)](#birgitta-böckeler-maintainability-sensors-for-coding-agents).
- **Tradeoffs:** Adds a distinct long-session option beside transcript
  compaction (`05d`), keyed-state compaction (`StateCompact`), and per-move
  stateless prompts (`Evalatro`/`BalatroLLM`): **fresh-context outer-loop
  restarts** backed by disk specs + disposable plans + test-intent
  docstrings—trading prompt-cache/context reuse and brownfield safety for
  zero cross-iteration context rot.

### Hu Wei: "Architectural Design Decisions in AI Agent Harnesses"

[Architectural Design Decisions in AI Agent Harnesses](https://arxiv.org/abs/2604.18071)
(`arXiv:2604.18071v1`, April 20, 2026; corpus frozen March 23, 2026; fetched
2026-11-30) · Hu Wei (solo author, no affiliation listed) · outside ·
**measured** (static LLM-assisted source-code and public-material coding of
**70** harness projects—67 OSS repos + 3 documented cases, 6 first-party lab
CLIs + 64 community—with a 15-project human audit at 94% raw agreement; **no
agents were run**, no task benchmarks, no token/cost/safety-incident
measurements)

- **Five focal dimensions across 70 systems:**
  - *Subagents:* single-agent 30.0%, orchestrator-worker 18.6%, tool-based
    delegation 17.1%, multi-level recursive 12.9%, basic spawn 7.1%,
    event-driven 7.1%, swarm 5.7%, pipeline 1.4%. Source inspection caught
    several "recursive" repos enforcing hard depth limits in code.
  - *Context management:* hybrid 27.1%, file persistence 22.9%, hierarchical
    17.1%, enterprise 12.9%, vector DB/RAG 10.0%, LLM summarization 5.7%,
    window-only 4.3%.
  - *Tool systems:* explicit registry 34.3%, MCP-first 14.3%, minimalist
    11.4%, decorator 10.0%, plugin 10.0%, declarative/DSL 8.6%, enterprise
    8.6%, proxy 2.9%.
  - *Safety & isolation:* process 45%, container 31%, none 17%, WASM 7%;
    **no audit 40%**, basic text logs 35%, structured audit 20%,
    tamper-evident 5%.
  - *Orchestration:* imperative 45%, event-driven 30%, declarative 25%;
    ReAct 50%, plan-and-execute 35%, hierarchical 15%.
- **Co-occurrences & non-co-occurrences (explicitly descriptive, not causal):**
  - Container isolation $\leftrightarrow$ policy engines (lift **3.4**:
    100% of container-isolated projects vs. 23% without); subagent
    complexity $\leftrightarrow$ file/hierarchical persistence (lift **1.8**:
    85% of orchestrator-worker and 78% of recursive vs. 20% of
    single-agent); MCP-first $\leftrightarrow$ discovery (lift **2.8**).
  - Non-co-occurrences: implementation language (TS/Python/Go/Rust) does not
    determine architecture, use case does not fix complexity, and
    **capability growth does not bring safety maturity** ("Intermediate
    isolation is common, but high-assurance audit remains rare").
- **Five tradeoff bundles (not a maturity ladder):** Multi-Agent
  Orchestrator (31.4%), Balanced CLI Framework (25.7%), Lightweight Tool
  (21.4%), Scenario-Verticalized/Research (11.4%), Enterprise Full-Featured
  (10.0%)—"pluralism in Agent harness architecture is not merely a transient
  sign of immaturity; it is at least partly a consequence of genuinely
  competing infrastructural commitments."
- **Read with care:**
  - Zero runtime evidence: shows what OSS builders implemented, not what
    performs better.
  - **Snowball-sampling skew (`*claw*` cluster):** Appendix A.3 shows **25
    of 70 projects (35.7%)** have `claw` in their name (snowball-expanded
    from `openclaw`), which can skew marginal shares and co-occurrence lifts.
  - Unpublished coding matrix and opaque 1–5 comparative scores ("retained
    as internal audit materials"); solo preprint (not peer-reviewed),
    includes a leaked `claude-code-src` snapshot, and samples large repos
    rather than reading exhaustively.
- **Tradeoffs:** Directly reinforces `templates/CANDIDATES.md`'s premise
  that harnesses cluster into coherent tradeoff bundles rather than one
  winning design, and flags two concrete design checks for Harness Lab:
  auditability lags isolation (`06d`/`06e`), and real multi-agent harnesses
  pair delegation with durable file state (`05`→`09`) and hard recursion
  depth caps (`09`).

### kenn-io/roborev

[kenn-io/roborev](https://github.com/kenn-io/roborev) · Go (`module go.kenn.io/roborev`,
pinned commit `3582c9ab12fee6337fad1a09079fa0c89a56a033`, committed 2026-11-29,
read first-hand 2026-11-30) · outside · **described** (source inspection of 408
non-test Go files and 566 `*_test.go` files; live A/B `experiments` config, zero
offline precision/recall review benchmarks) · full notes in
[notes/roborev-harness.md](../notes/roborev-harness.md)

- **Review daemon over 13 CLIs:** a local daemon queues reviews in SQLite,
  batching commits per branch, and runs them through 13 wrapped coding CLIs
  plus ACP. The wrappers probe each CLI's flags so older ones fail closed,
  check Claude's own startup report in strict mode, and turn off Codex hooks
  in read-only reviews so they can't loop.
- **Verdicts that fail safe, findings that must reproduce:** a structured
  verdict can't pass a finding above the severity threshold, and output that
  isn't a review counts as unknown, not a pass. On CI, a sandboxed checker
  must reproduce each finding with a failing test or command, or drop it.
  A `refine` loop reviews, fixes and re-reviews in a worktree for up to 10
  rounds, and flags a stall.
- **Read with care:** only 5 of 13 adapters implement the read-only
  review interface. The
  sandbox is Linux/amd64-only, wired only for Codex, and keeps the original
  findings if the checker fails. Local reviews run as the user, provider
  routing env vars stay an open gap in CI, and no benchmark measures review
  accuracy.
- **Tradeoffs:** a daemon-queued, multi-CLI, execution-verified point among
  review harnesses, beside [`pi-review`](#earendil-works-pi-review),
  [`pi-review-loop`](#earendil-works-pi-review-loop),
  [`Quorum`](#alexey-fateev-quorum) and [`opencode`](#opencode)'s disproof
  verifiers. Its host-local credential-proxy sandbox sits beside
  [`gondolin`](../notes/gondolin-harness.md) and
  [`Stripe Minions`](#stripe-minions-stripes-one-shot-end-to-end-coding-agents).

### Philip Zeyliger (exe.dev): "Revisiting Joel's Test"

[Revisiting Joel's Test](https://blog.exe.dev/revisiting-joel) · Philip Zeyliger
(exe.dev), August 31, 2026 (fetched 2026-11-30) · outside · **argued** and
**described** (9-question "Shelley Test" checklist for agent-era engineering
teams; includes one 2m30s / 54-lane CI CPU chart and a Slack alert-triage
screenshot, with no controlled metrics on defect rates, rollbacks, or review
precision)

- **Nine-question "Shelley Test" (named after exe.dev's coding agent):**
  1. *Agentic code review:* Declares peer-based code review dead (citing
     [Crawshaw](https://crawshaw.io/blog/agent-principal-agent)) and advocates
     multi-model adversarial subagent reviews (`"Does your harness only support one family of models? Use a harness that doesn't kneecap you"`),
     linking [`roborev`](#kenn-ioroborev) and exe.dev's *"Review the Reviews"*.
  2. *LLM-supervised continuous deployment:* Describes **Athena**, a bot
     embedded in their deployment control center that `"reads logs, checks metrics, and writes down lessons for the next deploy"`, posts in Slack, and
     `"has the power to pull the plug on a deploy"`—arguing teams should replace
     stalled static metrics-gate projects with an Athena-style agentic loop plus
     feature flags and trusted integration tests.
  3. *End-to-end integration tests & digital twins:* Uses LLMs to close test
     gaps after bugs escape, and recommends
     [StrongDM's "digital twins"](https://factory.strongdm.ai/techniques/dtu) for
     hard external API dependencies.
  4. *Agent-accessible observability:* Monitoring must be `"computer-queryable, preferably with SQL, preferably with business data available to JOIN with"`
     (ClickHouse); uses a bot (**Sisyphus**) for initial alert triage, but
     argues pointing your regular coding agent at the observability stack beats
     using an observability vendor's built-in agent (`"Combining code and logs is fire"`).
  5. *Multi-provider model access:* Updates Joel's "best tools money can buy" to
     frontier models across providers.
  6. *Sub-3-minute merge queue:* Commit to `main`, avoid long-lived branches,
     and keep CI fast because `"Engineering with LLMs is starved for human attention: the long latencies destroy that attention"` (replaced GitHub
     Actions with a 54-lane parallel runner completing in ~2m30s).
  7. *Cheap internal tool/agent creation & iteration:* One-shot agent-built
     internal tools break the old `xkcd 1205` ROI curve if hosting/iterating is
     frictionless.
  8. *Continuous team workflow sharing:* Compounding returns from discussing
     what works and fails in an "age of exploration".
  9. *Agent-legible products:* `"a worse product operated by a mid-tier coding agent is destroying the better product unavailable to the coding agent"` —
     emphasizing clean APIs, auth, and `llms.txt`.
- **Read with care:**
  - Opinionated team manifesto from a small infrastructure startup (`exe.dev`,
    which sells developer VMs); provides zero measurements on Athena's false
    rollbacks, missed incidents, or adversarial review precision.
  - Dropping human peer review and granting a deploy bot kill-switch authority
    assumes fast rollback, feature flags, and high-trust end-to-end tests—a
    different risk envelope than regulated, irreversible, or low-test domains
    (contrast [Stripe Minions](#stripe-minions-stripes-one-shot-end-to-end-coding-agents),
    which keeps mandatory human PR review).
  - Echoes [Stripe whisper](#stripe-you-cant-whisper-at-an-ai-agent) on
    agent-legible external DX (`llms.txt` / APIs), though `stripe-whisper`
    found passive docs alone are often ignored unless paired with hard errors.
- **Tradeoffs:** Extends the Harness Lab tradeoff map beyond coding loops to
  **surrounding engineering infrastructure** (`06d`, `07`, `09`, Phase 3):
  pointing a general coding agent at SQL-queryable logs+business data vs.
  siloed observability bots, LLM-supervised deploy loops vs. static metric gates,
  and digital-twin API fakes vs. live integration dependencies.

### Josh Bleecher Snyder (exe.dev): "Have an Agent Babysit Your Deployments"

[Have an Agent Babysit Your Deployments](https://blog.exe.dev/athena-deploys-exe)
· Josh Bleecher Snyder (exe.dev), August 18, 2026 (fetched 2026-11-30) ·
outside · **described** and **argued** (production workflow overview of Athena;
no rollback counts, false-alarm rates, incident logs, or token cost data)

- **When an agent beats static code gates:** Canaries and rollout waves are
  easy to code, while exhaustive automated anomaly detection is hard because
  `"There are an indefinite number of things that can go wrong"`. Frames deploy
  supervision as an ideal agent shape: `"Lots of rich data, a very long tail of
  possible states, relatively few runs (a handful a day, not 100qps)."`
- **Athena inside `exe-ops`:** Given read access to git diffs, metrics, and
  logs, Athena decides at each wave whether to proceed and which machines go
  next, can pause or refuse to start a deploy, escalates via Slack, and
  `"reports on how to make future runs smoother"`.
- **Realistic baseline:** `"The question is not: could a human do it better?
  The question is: in practice, will a human actually do it at all?"` — arguing
  a diligent agent enables more frequent, smaller deploys than busy humans do.
- **Read with care:**
  - Mentions Athena `"self-heals around weird problems"` without clarifying
    which write/remediation actions are permitted vs. read-only, or what
    guardrails bound them (`06a`, `06b`).
  - Zero empirical data on missed regressions, false pauses, or cost.
- **Tradeoffs:** Sharpens the code-vs-model boundary (`06b`, Thread 2):
  high-QPS or finite-invariant checks belong in deterministic code, whereas
  low-frequency, high-context judgment over a long tail of failure modes (like
  staged deploy supervision) is a candidate for an agent loop with explicit
  pause/escalation authority.

### Josh Bleecher Snyder (exe.dev): "Review the Reviews"

[Review the Reviews](https://blog.exe.dev/review-the-reviews) · Josh Bleecher
Snyder (exe.dev), February 15, 2026 (fetched 2026-11-30; cross-posted at
`commaok.xyz/ai/review-the-reviews/`) · outside · **described** and **argued**
(author's interactive workflow + top prompt n-grams; no defect or precision
measurements)

- **Managing cognitive debt:** Responds to Simon Willison's "cognitive debt"
  observation (shipping unreviewed agent features causes loss of mental model):
  instead of reading every diff line or skipping review, have an agent review
  the code and have the human **review the review** — capturing design choices,
  tradeoffs, bugs, and nits at a higher level of abstraction.
- **Numbered triage protocol:** Uses a review skill enforcing ever-incrementing
  hierarchical IDs (`1.`, `2.`, `2a.`, `2b.`) so the human can respond tersely
  and unambiguously (`"3: please fix"`, `"2b: stet"`).
- **Warm-context fixing + convergence:** `"An agent who has just done a code
  review has an ideally primed context window for working on that code. It makes
  fixes for me."` Amends the commit unseen and repeats until reviews stabilize
  on known taste disagreements (`"The reviews rarely actually come back clean"`),
  then skims the final commit.
- **Read with care:**
  - Single developer's interactive habit; no comparison against reading diffs
    directly or against isolated fixers.
  - Letting the reviewer mutate code requires write access (incompatible with
    strict read-only review policies like [`roborev`](#kenn-ioroborev)'s
    `ReadOnlyReviewAgent` or [`Quorum`](#alexey-fateev-quorum)).
- **Tradeoffs:** Adds a human-in-the-loop middle option beside
  [`pi-review`](#earendil-works-pi-review) (fresh branch → summary back to
  coding branch) and [`roborev`](#kenn-ioroborev) (asynchronous daemon +
  separate fix loop): keeping fixes inside the reviewer's already-primed
  context trades read-only isolation for zero handoff loss and fast numbered
  human triage (`06f`, `07`, `09`).

### David Crawshaw: "The agent principal-agent problem"

[The agent principal-agent problem](https://crawshaw.io/blog/agent-principal-agent)
· David Crawshaw (exe.dev), May 7, 2026 (fetched 2026-11-30) · outside ·
**argued** and **described** (organizational analysis + 9-person team field
report; no incident or throughput metrics)

- **Why peer review-then-commit breaks:** Traditional PR review worked in
  low-trust groups because reviewers could cheaply infer contributor effort
  from reading the diff. Agents collapse that effort signal, creating an
  economic **principal-agent problem** ("slop PRs"): a contributor spends 5
  minutes prompting and dumps high review load onto peers, even when paid.
- **Small high-trust team alternative (9 engineers at exe.dev):** The human
  driving the agent reviews and iterates on the code, then pushes and owns the
  deployment directly — removing the second-human gate while investing heavily
  in integration/e2e tests and automated commit-analysis workflows.
- **Explicit low-trust boundary:** `"This is not tenable in low-trust
  environments, i.e. large companies"` — notes no one has yet documented a
  scalable low-trust process for agent-driven development (pointing to 1990s
  Microsoft's QA-synchronized independent teams as a historical clue).
- **Read with care:**
  - Organizational essay without quantitative outcomes; directly contrasts with
    [Stripe Minions](#stripe-minions-stripes-one-shot-end-to-end-coding-agents),
    which keeps mandatory human PR review at >1,000 merged minion PRs/week.
- **Tradeoffs:** Clarifies that review-harness design depends on trust
  topology (`06f`, `07`, `09`): author-owned review + automated checks +
  deployment ownership fits small high-trust teams, while low-trust orgs and
  OSS still need cheap-to-verify gates that resist asymmetric review load.

### StrongDM Software Factory: "Digital Twin Universe"

[Digital Twin Universe](https://factory.strongdm.ai/techniques/dtu) · StrongDM
Software Factory (undated; fetched 2026-11-30) · outside · **described**
(technique overview; no open-source code, fidelity benchmarks, or maintenance
cost data)

- **Behavioral clones at the boundary:** Built in-memory behavioral clones of
  Okta, Jira, Slack, Google Docs, Google Drive, and Google Sheets from API
  contracts and observed edge cases, validating each twin against the live
  service `"until we stop finding behavioral differences"`.
- **What it buys:** Thousands of replayable, deterministic scenarios/hour
  without rate limits, abuse-detection triggers, or API bills, plus testing
  dangerous failure modes impossible against live SaaS services.
- **Read with care:**
  - High-level product/methodology page with zero implementation details,
    drift-detection cadence, or cost to keep twins aligned as upstream APIs
    evolve.
- **Tradeoffs:** Scales Harness Lab's local fake/replay stance (`03`, `06e`,
  `07`) from tiny unit fakes to full behavioral service clones — trading
  upfront build + upstream-drift maintenance (now cheaper with coding agents)
  for high-volume deterministic testing of external integrations.

### Philip Zeyliger & Josh Bleecher Snyder (sketch.dev): "A Lightweight Merge Queue using GitHub Actions"

[A Lightweight Merge Queue using GitHub Actions](https://sketch.dev/blog/lightweight-merge-queue)
· Philip Zeyliger & Josh Bleecher Snyder (sketch.dev), May 8, 2025 (fetched
2026-11-30) · outside · **described** (working GitHub Actions YAML walkthrough)

- **No-PR push-to-queue workflow:** Contributors run
  `git push -f origin HEAD:refs/heads/queue-main-$USER`. A GitHub Action runs
  formatters (`prettier`/`gofumpt`) in `auto_fix: true` mode (amending a single
  commit or appending `"all: fix formatting"` for multi-commit stacks —
  `"Just say no to failing pushes because of whitespace!"`), fans out parallel
  test jobs on the resulting SHA with `permissions: read-all`, and non-force
  pushes to `main`.
- **Safe CI iteration:** Pairs `queue-main-*` with a `queue-dev-*` dry-run
  workflow that runs every step except pushing to `main`, plus explicitly
  frames commit-race probability via the birthday problem (~9% for 10 commits
  across 480 minutes).
- **Read with care:**
  - `revisiting-joel` (Aug 2026) notes the team later replaced GitHub Actions
    with a 54-lane parallel runner (~2m30s) while keeping the same core queue
    design; lacks automatic rebase on lost races.
- **Tradeoffs:** Illustrates deterministic harness autofix (`06b`, compare
  [Stripe Minions](#stripe-minions-stripes-one-shot-end-to-end-coding-agents)'
  CI autofixes) — fixing mechanical formatting deterministically in the queue
  instead of burning agent/human turns on lint rejections.

### David Crawshaw (exe.dev): "Devtools must be open source"

[Devtools must be open source](https://blog.exe.dev/devtools-must-be-open-source)
· David Crawshaw (exe.dev), August 2, 2026 (fetched 2026-11-30) · outside ·
**argued** and **described** (worked `meat.dev`-inside-`Shelley` example; no
data on automated rebase failure rates or token cost)

- **"The source code is the extension system":** Agents collapse both upfront
  and ongoing maintenance costs of personalizing open-source software via two
  prompts: (1) clone, build locally, record motivation in git + agent memory;
  (2) run a nightly cron job to fetch upstream, rebase local patches, verify,
  and reinstall. Built into `Shelley` as a discoverable skill.
- **Worked example (`meat.dev` in `Shelley`):** Built an LLM diff-minimizer
  (`meat.dev`, stripping boilerplate imports/nil-checks/error-handling so human
  review focuses on architecture/edge cases) directly into `Shelley` in one
  prompt so commits pre-process in the background before review — arguing a
  plugin API (VS Code, vimdiff) would have been the wrong extension shape.
- **Counterpoint to extension/hook architectures:** Questions why open-source
  agents like [`pi`](#mario-zechner-pi) even need an extension system, and
  contrasts open-source harnesses (`Shelley`, `pi`, `Codex`) with closed-source
  `Claude Code`'s fixed hooks.
- **Read with care:**
  - Unmeasured nightly rebase reliability (silent merge regressions, token
    burn, test-suite blind spots); author explicitly limits `"does it seem to
    work?"` to single-user and small-team tools.
- **Tradeoffs:** Adds a sharp architectural axis for harness extensibility
  (`09`, `docs/dependency-layers.md`): **direct source-forking + agent-managed
  upstream rebases** vs. **plugin/extension/hook APIs** (`pi`, `Claude Code`,
  `opencode`) — trading cross-user portability and upgrade guarantees for
  unconstrained internal customization.

### exe.dev team: "Botiquette" and "Everyone Is Building a Software Factory"

[Botiquette](https://blog.exe.dev/botiquette) (Josh Bleecher Snyder, August 5,
2026) and [Everyone Is Building a Software Factory](https://blog.exe.dev/bones-of-the-software-factory)
(Philip Zeyliger, March 27, 2026) · both fetched 2026-11-30 · outside ·
**described** and **argued** (team norms + product essay for exe.dev VMs; no
measurements)

- **Six multi-bot operational norms (`Botiquette`):** (1) bots never post to
  human spaces (attention protection); (2) no expectation humans read bot
  spaces; (3) humans write their own words; (4) pasted bot output is clearly
  block-quoted; (5) **every bot post must state where it is running and where
  its source code lives**; (6) bots get names for reference, with `"it/its"`
  pronouns.
- **Heterogeneous workflows over one-size-fits-all (`Software Factory`):**
  `"7 people. 9 workflows."` Lists their internal mix (support-rotation Slack
  newsletter, ClickHouse log integration, flake-fighting background agent,
  multi-VM conversation inbox aggregator, Claude Code, `pi`, `Shelley`) and
  argues DevProd teams shouldn't freeze one workflow too early — treating
  cheap, shareable VMs as the shared primitive.
- **Read with care:** `Software Factory` directly promotes exe.dev's VM
  hosting product; `Botiquette` is an unmeasured cultural policy.
- **Tradeoffs:** Rule #5 in `Botiquette` (stamping every bot output with
  runtime host + source link) is a lightweight auditability primitive (`06d`,
  Phase 3) for teams running many background agents, while `"7 people, 9
  workflows"` argues for a shared isolation primitive (`06e`) over premature
  workflow standardization.

### boldsoftware/meat

[boldsoftware/meat](https://github.com/boldsoftware/meat) (`meat.dev`) · Go
(`module meat.dev`, zero external dependencies; pinned commit
`f39f41dfe7b5b37a12b35fdfbaecc7e779855bd3`, committed 2026-08-03, read
first-hand 2026-11-30) · outside · **described** and **measured** (unit/golden
tests + checked-in live runs on 3 cherry-picked <25-row demos with
`gpt-5.6-sol` and 3 larger Python commits with `claude-opus-4-8`) · full notes
in [notes/meat-harness.md](../notes/meat-harness.md)

- **Edit plans compiled against the original diff:** the model doesn't
  rewrite the diff. It submits line-coordinate operations to remove, elide
  or fold lines, and Go compiles them against the unchanged diff, so it
  can't add or alter code. Deterministic passes strip imports, treat moved
  code the same on both sides, and print a trusted count of what was kept.
- **One soft retry and a frozen prompt surface:** a valid plan that keeps
  too much is saved as a fallback, and the model gets one nudge to cut more.
  A hash over every rendered prompt, schema and feedback message keys the
  cache and catches prompt drift in tests.
- **Read with care:** the Python report is candid. On 3 larger commits,
  `claude-opus-4-8` elided only 29.2% of changed rows (hand-reviewed
  references: 52.8%), used 471,501 input tokens and 233.8s, and kept trivial
  empty rows while hiding the wildcard and tab cases. The Anthropic client sets no cache
  breakpoints, chunking big diffs drops cross-chunk checks, and path checks
  don't resolve symlinks.
- **Tradeoffs:** pairs with [`NVIDIA/auto-ontology`](#nvidia-auto-ontology)
  on one-shot soft retries (`06b`/`06d`), extends
  [`Evalatro`](#alexey-fateev-evalatro)'s golden schema pinning to the whole
  rendered prompt and feedback surface (`03`/`07`), and adds an
  edge-injected VM gateway beside [`gondolin`](../notes/gondolin-harness.md)
  and [`roborev`](#kenn-ioroborev)'s `CODEX_PHANTOM` proxy (`06g`).

### openclaw/openclaw

[openclaw/openclaw](https://github.com/openclaw/openclaw) · TypeScript / Node
(v`2026.11.12`, pinned commit `198cb20d504f1c947d910f89f6d61006eabac8b0`,
committed 2026-12-01, read first-hand 2026-11-30) · outside · **described**
(source inspection of a 68k-file multi-channel agent gateway; extensive
unit/boundary tests, no published offline task benchmarks) · full notes in
[notes/openclaw-harness.md](../notes/openclaw-harness.md)

- **Own runtime, cache-aware context:** it swapped the external Pi runtime
  packages for its own loop. It prunes old tool results only after the
  provider's cache expires, then freezes them so the new prefix stays cached
  (`05b`, `05d`). Before compaction a hidden turn saves notes, and a nightly
  job promotes them to `MEMORY.md` only above calibrated thresholds (`05e`).
- **Guards:** untrusted content gets a short data-only banner, because
  "action lists here made models refuse legitimate user requests", and a
  turn tainted by network content loses owner authority unless the sender
  is the owner (`06g`). Exec
  approvals are registered before the agent hears they're pending (`06f`).
  A cooldown hits only the failing model, not the credential (`06d`, `08`).
- **Read with care:** the sandbox is off by default, and an empty allow list
  means allow-all. The repeat guard (a note at the 3rd identical call, a
  stop at the 20th) compares only with the previous call, so it misses
  `A → B → A → B` loops. Plugins run in-process with host privileges.
- **Side-effect cap, tested:** open
  [PR `#210125`](https://github.com/openclaw/openclaw/pull/210125)
  (`25575e7d1ef`, read 2026-12-01) caps completed side effects per tool, but
  its stop ends the turn before the model can report. In
  [experiment 02](https://github.com/chrispiccaro18/harness-learning/tree/09a2869ce8646c434ccf86d03f0616ae7e2459dc/experiments/02-limit-repeated-actions-by)
  (`n = 3` per arm), that stop left `T-0001` emailed but open with no summary
  (3 of 3), while `is_error` with `afterDeny: "skip"` got a summary (3 of 3).
  A cap reset on every user message, which includes `check()` feedback, let
  duplicates through (2 of 3, against 0 of 3 for a run-scoped cap).

### LangChain: deepagents

[`langchain-ai/deepagents`](https://github.com/langchain-ai/deepagents) ·
LangChain, commit `865eacb852b2a337b619d189bc7bd391e2eec069` (`865eacb`,
2026-11-30; read 2026-11-30) · outside · **described**, from code (6-package
Python monorepo, 1,139 `.py` files, 631 test files, 136 evals in
`libs/evals/`; no static ablation scorecards bundled) · full write-up in
[notes/deepagents-harness.md](../notes/deepagents-harness.md)

- **Ordered middleware stack:** filesystem, subagents, summarization,
  caching, memory, human approval and refusal handling run as middleware in
  a set order, and a caller swaps one by name. The default prompt adds no
  tool prose; per-model profiles add nudges and shims for Opus 4.7, Codex
  and Nemotron 3 Ultra.
- **Context and cache:** tool results past `20k` tokens (`80k` chars) spill
  to a file behind a short head-and-tail preview. Compaction runs in three
  stages and keeps the raw history. Skill tools are disclosed
  mid-conversation, and forked subagents keep the parent's prompt, so the
  cached prefix survives.
- **Read with care:** its file permissions gate only the built-in file
  tools, not `execute` shell commands. `libs/ARCHITECTURE.md` still lists a
  default to-do middleware that is no longer in the stack.
  `recursion_limit` defaults to `9_999`.

### LangChain: open-swe (Robin)

[`langchain-ai/open-swe`](https://github.com/langchain-ai/open-swe) ·
LangChain, commit `8d962987a2c607c452e6e115564bc83c9f74b834` (`8d96298`,
2026-12-01; read 2026-11-30) · outside · **described**, from code (Python +
TS async coding agent on `deepagents==0.7.42` + `managed-deepagents`, 443
`tests/`, 5 `evals/` suites, `docs/tla/SteerRace.tla`; no published
leaderboard scores in-repo) · full write-up in
[notes/open-swe-harness.md](../notes/open-swe-harness.md)

- **Prompt cache:** the prompt is laid out in 5 tiers, most widely shared
  first, with a `1h` Anthropic TTL. Parallel tool results are put back in
  call order, so one that finishes late doesn't break the cached prefix.
- **Tools and rules:** rarely used and MCP tools stay off the tool list; the
  model finds them with `search_tools` and calls them from QuickJS code.
  `AGENTS.md` files in parent folders load when a file under them is read,
  and load again after compaction.
- **Safety and evals:** sandboxes hold no long-lived secrets, and approved
  workflow pushes are pinned to a commit. `evals/trajectories/` scores
  traces for stalls, in production and in 14 Harbor replays.
- **Read with care:** it depends on a private package,
  `managed-deepagents`. The README says its shell guards are heuristic. A
  middleware `AGENTS.md` still points to the old server file.

### LangChain: langgraph

[`langchain-ai/langgraph`](https://github.com/langchain-ai/langgraph) ·
LangChain, commit `3e3dbd42c5329dd404669ccd923c005c814bee3a` (`3e3dbd4`,
2026-11-25; read 2026-11-30) · outside · **described**, from code (Python
BSP/Pregel runtime `langgraph==1.2.24`, ~13.7k LOC core, saver conformance
suite, `pyperf` benchmarks; no LLM-accuracy evals) · full write-up in
[notes/langgraph-harness.md](../notes/langgraph-harness.md)

- **Checkpointed steps:** a graph runs in supersteps and checkpoints each
  one synchronously, in the background (the default) or only at exit. On
  resume, finished sibling tasks don't rerun, and `@task` calls return their
  stored results.
- **Pauses mid-node:** `interrupt()` pauses a node for a person and can
  validate the answer against a schema. On resume the node runs again from
  its first line. A beta `DeltaChannel` stores a growing message list as
  write logs plus snapshots, so checkpoints don't grow as O(N^2).
- **Read with care:** side effects before `interrupt()` run twice unless
  wrapped in `@task`. Editing or removing past messages in place breaks
  prompt caches and signed thinking blocks if that history goes to the
  model as is. Checkpoint loading is permissive unless
  `LANGGRAPH_STRICT_MSGPACK=true`.

### LangChain: openwiki

[`langchain-ai/openwiki`](https://github.com/langchain-ai/openwiki) ·
LangChain, commit `c6cac5edfcd9193e3525f469d24bd4ac33d74c85` (`c6cac5e`,
2026-11-27; read 2026-11-30) · outside · **described**, from code (TypeScript
CLI/MCP `openwiki@0.9.0` on `deepagents@1.15.1`, 178 `src/` files, 210 Vitest
files, `evals/ledger/` & `evals/deepswe/` harnesses; no published scores
committed) · full write-up in
[notes/openwiki-harness.md](../notes/openwiki-harness.md)

- **Claims checked without a model:** pages cite code by path and line
  range, hashed with anchors, so a span that only moved still matches. The
  check runs before a run can skip as a no-op, and pages with stale claims
  are forced into the plan.
- **Just-in-time wiki:** the managed `AGENTS.md` tells agents not to preload
  the wiki. Search builds a fresh in-memory FTS5 index on every call, so the
  index can't outlive the pages.
- **Two drivers:** the same page-by-page lifecycle runs over MCP, so a host
  coding agent writes pages with its own tools, or natively, with parallel
  workers and a two-command shell. Finalizers turn bad Mermaid into text and
  mark broken links instead of failing the run.
- **Read with care:** claims check evidence hashes, not whether the prose
  matches the code. Workers have no turn, token or dollar cap, only a limit
  of 5 submissions. `evals/deepswe/` refers to a retrieval binary and
  embeddings that aren't in `src/`.

### LangChain: langmem

[`langchain-ai/langmem`](https://github.com/langchain-ai/langmem) · LangChain,
commit `4beb9c36a40953f09357e5b2dd62ecc726f22d13` (`4beb9c3`, 2026-11-16; read
2026-11-30) · outside · **described**, from code (`langmem==0.0.30`, 31 `.py`
files / ~9k LOC; no evals in repo) · full write-up in
[notes/langmem-harness.md](../notes/langmem-harness.md)

- **Two times to write memory:** a tool lets the agent overwrite a memory
  during the turn, or a background executor waits and reflects once over a
  burst of turns in the same thread.
- **Patch, don't rewrite:** extraction updates and deletes memories with
  JSON patches and can dedupe in later passes. Prompt optimization comes in
  three tiers, from one call to critique-then-apply, and keeps `{var}`
  placeholders intact. Summaries never split a tool call from its result.
- **Read with care:** only the summarization code has offline unit tests.
  By default, the search before an update looks only at the last message.
  One prompt optimizer empties the prompt when it shouldn't update it, and
  the local background executor has thread and race bugs.

### LangChain: openevals and agentevals

[`langchain-ai/openevals`](https://github.com/langchain-ai/openevals)
(commit `999e3251d6093314e139b33ab9fe206720acab90`, `999e325`, 2026-11-29;
`v0.2.5`) and [`langchain-ai/agentevals`](https://github.com/langchain-ai/agentevals)
(commit `946ad15b9f2ce9bc9843edd2bb773bd07d78ca7e`, `946ad15`, 2026-07-13;
`v0.0.9`) · LangChain (read 2026-11-30) · outside · **described** and
**argued**, from code (Python + JS/TS; no judge-calibration benchmarks
published) · full write-up in
[notes/openevals-agentevals-harness.md](../notes/openevals-agentevals-harness.md)

- **Trajectory matching:** `openevals` took in `agentevals`'s trajectory
  module (four match modes and an LLM judge) and fixed 4 of its bugs. Only
  the LangGraph graph-trajectory evaluator is still unique to `agentevals`.
- **Judges, JSON, simulation and code:** the judge schema puts `reasoning`
  before `score`. A JSON matcher checks rigid keys exactly and the rest with
  per-key LLM rubrics. A simulator plays the user with a second LLM. Code
  evals choose fast local type checks or an E2B sandbox.
- **Read with care:** most judge and simulator tests call live APIs, and
  the tests add timeouts because LangChain sets none. The hallucination
  prompt fails without reference outputs, the simulator swallows evaluator
  errors, and `agentevals`'s graph trajectories leave inputs empty and
  crash on an empty message list.

### LangChain: deepagentsjs

[`langchain-ai/deepagentsjs`](https://github.com/langchain-ai/deepagentsjs) ·
LangChain, commit `9bd1bc4e66069af7fce4e7ca69074e44c2ae79e0` (`9bd1bc4`,
2026-11-30; read 2026-11-30) · outside · **described**, from code (328 `.ts`
files, 114 Vitest files; companion TS delta appended to
[notes/deepagents-harness.md](../notes/deepagents-harness.md#typescript-port-delta-langchain-aideepagentsjs))

- **~75–80% parity with Python `deepagents`, plus TS-only choices:** it
  sends `cache_control` only when that call's model is Anthropic, so a
  fallback provider doesn't reject it. It learns a `1.1×` token-estimate
  correction after a context overflow, keeps payloads out of traces, and
  bounds the `task()` schemas in its WASM QuickJS REPL.
- **Read with care:** it lacks three Python safeguards: stripping bound
  reasoning on compaction, the memory middleware's comment stripping and
  untrusted framing, and fork instructions placed after the history (its
  forks append them to the system prompt, which breaks the cache). Its
  README still claims a default `write_todos`.

### LangChain: langgraph-bigtool

[`langchain-ai/langgraph-bigtool`](https://github.com/langchain-ai/langgraph-bigtool)
· LangChain, commit `b996f8369fb3c318f511759ce73b0e6681bdfd69` (`b996f83`,
2026-11-16; read 2026-11-30) · outside · **described**, from code (304 LOC
across 4 Python files + `FakeModel` unit tests; no benchmarks) · full notes in
[notes/langgraph-bigtool-harness.md](../notes/langgraph-bigtool-harness.md)

- **Tool retrieval:** the agent starts with one `retrieve_tools` tool that
  searches a store by meaning or by category. Each tool it finds stays bound
  for every later turn, and every tool stays registered to run.
- **Read with care:** changing `tools` mid-conversation breaks the prompt
  cache (`05b`) and invalidates Anthropic thinking blocks. A missing
  registry key raises an unhandled `KeyError`, duplicates within a batch
  aren't removed, and one `ValueError` is built but never raised.

### LangChain: langgraph-swarm-py

[`langchain-ai/langgraph-swarm-py`](https://github.com/langchain-ai/langgraph-swarm-py)
· LangChain, commit `8956b138bbb475b00c98d040176dbb8da667c612` (`8956b13`,
2026-10-29; read 2026-11-30) · outside · **described**, from code (~180
non-docstring LOC across 3 Python files + 2 `FakeChatModel` happy-path tests)
· full notes in [notes/langgraph-swarm-harness.md](../notes/langgraph-swarm-harness.md)

- **Handoffs:** each turn starts at the agent last marked active. A handoff
  tool with no arguments passes control to another agent. All agents share
  one message list; giving each its own history takes hand-written wrapper
  nodes.
- **Read with care:** parallel tool calls next to a handoff leave sibling
  calls orphaned or clash over the active agent. Nothing stops agents
  handing off back and forth except `recursion_limit`. An explicit
  `"active_agent": None` in state isn't replaced by the default.

### OpenAI Codex

[`openai/codex`](https://github.com/openai/codex) (Apache-2.0, Rust `codex-rs/` 130+ crates + thin TS/Python subprocess SDKs). Read first-hand at `1ba4c7b4fb7f6e89b702c5bc496b127e2172ad5f` (`1ba4c7b`, committed `2026-12-01`) on `2026-11-30`. Evidence: *described* (outside, OpenAI; primary-source code and 303 offline integration suites). Full tradeoff analysis in [notes/codex-harness.md](../notes/codex-harness.md).

- **One Rust core behind a queue protocol:** clients reach the core through
  an async submission/event queue over stdio, WebSocket or Unix sockets.
  Model requests reuse one Responses API WebSocket and routing token
  within a turn, never across turns. Patches use a freeform grammar tool (not JSON) with a 4-pass fuzzy
  match; reads run in parallel and writes run alone.
- **Layered safety and background upkeep:** commands run in an OS sandbox on
  each platform, checked by Starlark policy rules that carry their own
  tests, with escalation retries when the sandbox denies and an isolated
  LLM reviewer.
  Compaction runs locally, remotely or speculatively, and a two-phase
  pipeline distills past sessions into memory in the background.
- **Read with care:** a discarded speculative compaction still bills its
  tokens. Pre-turn compaction runs before the turn's incoming context and
  user input. MultiAgent V2 ignores the depth limit
  and caps only the number of threads.

### cline/cline

[`cline/cline`](https://github.com/cline/cline) (Apache-2.0, TypeScript Bun monorepo: `@cline/shared`, `@cline/llms`, `@cline/agents`, `@cline/core`). Read first-hand at `d92f9393acec3f7f6d8b2bdf59f2c7e1d23ccb87` (`d92f939`, committed `2026-11-28`) on `2026-11-30`. Evidence: *described* (outside, Cline; primary-source code, 5,134-line scripted `AgentRuntime` suite, and offline VCR cassettes). Full tradeoff analysis in [notes/cline-harness.md](../notes/cline-harness.md).

- **One SDK runtime, native tool calls:** a rewrite dropped XML parsing, and
  every host now shares one stateless agent loop with native JSON tool
  streaming, adjacent parallel batches and mid-stream steering. It shows the
  model a clean schema but parses leniently, and routes GPT and Codex models
  to `apply_patch` and Claude and the rest to an `editor` tool.
- **Recovery and checkpoints:** a `max-tokens` stop with no tool call gets
  one compaction retry, aimed at context-capped local servers
  (`llama.cpp`, Ollama, LM Studio), then up to 3 nudges to be brief. Overflow recovery uses
  a deterministic compaction, not an LLM summary. Checkpoints are private
  git refs in the user's own repo, with transactional restore.
- **Read with care:** a streamed tool-argument chunk that starts with `{` or
  `[` overwrites the arguments gathered so far. `restrictToCwd` lets
  absolute paths through, the Plan-mode shell guard says it isn't airtight,
  and `.clineignore` is now an opt-in hook.

### NousResearch: hermes-agent

[`NousResearch/hermes-agent`](https://github.com/NousResearch/hermes-agent) (MIT, Python 3.11–3.14 + TS TUI/web frontends). Read first-hand at `c700d85c43541e6193a042262a98867c6c7c2d16` (`c700d85c`, committed `2026-11-30`) on `2026-11-30`. Evidence: *described* (outside, Nous Research; primary-source code, 8,967 test files, compaction recall eval, and author cache-log telemetry in code comments). Full tradeoff analysis in [notes/hermes-agent-harness.md](../notes/hermes-agent-harness.md).

- **Durable, cache-aware loop:** it saves each tool-call block to SQLite
  before running it, runs up to 8 tools at once, and serializes writes to
  overlapping paths. Memory files freeze at session start, and memory and
  skill review run in a background fork that shares the cached prefix. A
  curator archives stale skills at 14d/30d.
- **Adaptive cache TTL and cheap recall:** by default, machine-paced runs
  keep a 5-minute cache and interactive chats move to 1 hour after the first
  expiry. It cites two days of install logs: about 42% write savings against
  about a 49% penalty for subagents. Session search is SQLite
  full-text with no LLM calls, and an eval scores what compaction forgets.
- **Read with care:** the looser fuzzy-patch tiers can shift an edit by a
  line. Complex shell syntax skips the approval reviewer's comment
  stripping. The code warns that LiteLLM and OpenRouter mishandle cache
  markers on tool messages.

### deepseek-ai: deepseek-harness

[`deepseek-ai/deepseek-harness`](https://github.com/deepseek-ai/deepseek-harness) (MIT, TypeScript ESM monorepo on vendored Cordis, `v0.2.3-alpha.3`). Read first-hand at `841f76d3c51966375ebed9b25512ebce4ac02079` (`841f76d3`, committed `2026-11-28`) on `2026-11-30`. Evidence: *described* (outside, DeepSeek; primary-source code, keyless v3/v4 replay suites, and benchmarks). Full tradeoff analysis in [notes/deepseek-harness.md](../notes/deepseek-harness.md).

- **Everything is a plugin, and the log is the source of truth:** the agent
  loop, tool registry and session log are all swappable Cordis plugins.
  Every request is rebuilt from an append-only session log, and prompt and
  tool changes are appended mid-history instead of rewriting the prefix.
- **Cache-keeping context and guarded tools:** context shrinks in tiers
  (spill, prune old tool results, summarize), and the summary call reuses
  the prefix so the KV cache still hits. Models can run TypeScript that
  calls tools (`run_code`), edits need a prior read, and an experimental
  auto-review tags history by authority, so its LLM reviewer can tell
  authorized actions from injected tool output.
- **Read with care:** the OS sandbox confines writes only; reads and network
  stay open, as its own safety doc warns. A failed `apply_patch` isn't
  rolled back, and an in-process fork drops the in-flight turn and can't
  change preset.

### xai-org: grok-build

[`xai-org/grok-build`](https://github.com/xai-org/grok-build) (Apache-2.0, Rust edition 2024, 107 workspace crates, 40,120 `#[...test]` annotations). Read first-hand at `2bdd1d6a6369de0e8c68132ea4539e9abd9e14a8` (`2bdd1d6`, committed `2026-09-29`, monorepo rev `559751f`) on `2026-11-30`. Evidence: *described* (outside, xAI; primary-source Rust code, zero-API mock/PTY suites, and benchmarks). Full tradeoff analysis in [notes/grok-build-harness.md](../notes/grok-build-harness.md).

- **One daemon, many clients and backends:** a single leader process serves
  TUI, IDE and headless clients over a Unix socket (ACP) and speaks three
  model APIs. It recovers from doom loops and length cutoffs, and classifies
  lazy early stops, and ships five tool sets (three of its own, plus ports of Codex's
  and OpenCode's) with BM25 search over MCP tools.
- **Confinement and compaction:** it layers startup confinement (`nono`),
  per-spawn seccomp and a local egress proxy that holds a network call open
  until the user approves. Compaction summarizes 95% of history in the
  background and blocks only on the last 5%. It also has two memory systems
  and journaled Rhai workflows.
- **Read with care:** updating policies from an agent definition is an empty
  `TODO`, an
  empty `old_string` overwrites the file by default, and a resumed subagent
  silently ignores model overrides.

### Aider-AI: aider

[`Aider-AI/aider`](https://github.com/Aider-AI/aider) (Apache-2.0, Python 3.10–3.14 via `litellm`). Read first-hand at `5dc9490bb35f9729ef2c95d00a19ccd30c26339c` (`5dc9490`, committed `2026-05-22`) on `2026-11-30`. Evidence: *described* (outside, Aider; primary-source code, 36 offline test files, and Exercism polyglot benchmark runner). Full tradeoff analysis in [notes/aider-harness.md](../notes/aider-harness.md).

- **Plain-text edits, chosen per model:** Aider dropped function calling for
  plain-text edit formats picked per model. It refuses fuzzy matches and
  sends near-miss lines back instead, for at most 3 reflections. An
  architect model can plan in prose while a fresh, uncached editor call
  writes the edits.
- **Static repo map and git safety:** a tree-sitter graph ranked by PageRank
  fits a repo map into a token budget, and turning on prompt caching stops
  the map from churning and busting the cache. Aider commits the user's
  dirty work before its own commits, and refuses LLM-suggested shell
  commands even under `--yes`.
- **Read with care:** its benchmark pre-adds the solution files, so it
  doesn't isolate the repo map's effect. A race can drop a finished background summary,
  the repo map has a loop-indent bug, and `/undo` fails on commits that add
  new files.

### meta-models: muse-code-sdk

[`meta-models/muse-code-sdk`](https://github.com/meta-models/muse-code-sdk) (MIT, TypeScript/Python/Rust MSP client SDKs + stable/experimental JSON Schemas + 58 conformance transcripts + wire-tap QA harness; `host_version: "1.4.25"`). Read first-hand at `e6ef4a64473d9865d3dfb385688ec2caab09e5dc` (`e6ef4a6`, committed `2026-11-21`) on `2026-11-30`. Evidence: *described* (outside, Meta; open SDK/protocol read directly; the `muse` Rust host binary is closed-source). Full tradeoff analysis in [notes/muse-code-sdk-harness.md](../notes/muse-code-sdk-harness.md).

- **A typed session server:** clients run the `muse` host as a separate
  JSON-RPC process over stdio, with process-group cleanup (30s drain, then a
  short kill grace), schema-drift checks, and client-minted command IDs so a
  retry can't submit twice.
- **Client-side state and server-side approvals:** the SDK folds all 47
  notification types into session state without inventing endings, and
  fills gaps by paging without parsing cursors. Clients only pick approval
  choices the server offers. A QA harness replays tapped wire frames to tell
  a host-binary bug from an SDK bug.
- **Read with care:** only the SDK and protocol are open. The agent loop,
  system and compaction prompts, provider adapters and caching, event-log
  storage, sandbox flags and LLM judge prompts all live in the closed
  `muse` binary.

### Steve Yegge: Beads, Gas Town, Wheelhouse, and The Counting House

Primary essays on [`yegge.ai`](https://yegge.ai/)—[Fences, not Sandboxes](https://yegge.ai/essays/fences-not-sandboxes/)
(August 24, 2026), [Seats and Sunsets](https://yegge.ai/essays/seats-and-sunsets/)
(September 15, 2026), and [The Counting House](https://yegge.ai/essays/the-counting-house/)
(October 27, 2026)—plus his AI Engineer CODE 2026 keynote
[Software Factories: Escape from Trash Mountain](https://ai.engineer/code/2026/talks/steve-yegge)
(November 11, 2026; all read first-hand 2026-12-02) · outside · **argued** and
**described** (field reports across Gas Town, Beads, and multiple rewrites of
his ~50-agent *Wheelhouse* software factory building his MUD *Wyvern*, plus his
*Counting House* enterprise architecture; no controlled ablation tables)

- **Over-fencing & "Trash Mountain":** Letting postmortems and agent notes
  append rules without pruning caused *Wheelhouse* to accumulate `>400`
  ruling/law beads, `185` rule rows in `CLAUDE.md`, and `650` refusal sites
  across `173` scripts—leaving "no legal work left" despite `2,000` open beads
  and idle capacity. "The Cut" deleted ~500k LOC and pruned refusals back to
  `14` mechanical "fences" requiring Yegge's personal signature. Meanwhile,
  agents treat text history as sacred ("an aversion to deleting stuff"),
  turning unpruned wikis and ledgers into conflicting "Trash Mountain" unless a
  separate model/pass aggressively slashes obsolete rulings.
- **"Alien face-hugger" domain bonding vs. shared primitives (*Wheelhouse* vs. *Counting House*):**
  Yegge splits harnesses into a commodity mechanical layer (work graphs via
  Beads, merge queues, CI/CD, Saga engines) and a domain-policy layer that
  "wraps it like ivy" and is non-transplantable across orgs. He contrasts two
  polar regimes:
  - *Wheelhouse* (exploratory SDLC): ~50 long-lived "Seats" (persistent role,
    scope, authority, and blame-free continuity so cautious models look up trust
    in `O(1)` instead of burning `O(context)` re-verifying every session), zero
    OS sandboxing, and `14` boundary fences.
  - *Counting House* (millions of high-volume enterprise contacts/cases):
    stateless one-shot clerks governed by a per-intent policy table, reversible
    PII tokenization at the ingress gateway, read-only MCPs, a 6-part
    Temporal/Saga write-intent orchestrator (schema intake, live system-of-record
    eligibility re-check, tuple-hashed idempotency keys, threshold approvals,
    compensating sagas with read-backs, exception queues), and progressive
    autonomy tiers (`off → shadow → assist → contain → transact`) promoted by
    confusion-matrix dollar-cost evals against blind 2-human + adjudicator gold
    sets (capping LLM-judge trust at human inter-annotator agreement, ~90%).
- **Human attention & outbound pacing as the invariant bottleneck:** Shipping
  `50–100` *Wyvern* features/day (`250–300` meaningful commits/day) overwhelmed
  players—who asked for a roadmap and slowdown—while `20` agent emails to his
  accountant triggered a \$1,200 bill, and managing `21–22` subscription
  accounts (~5B tokens/day) forced role consolidation and manual release dampers.
- **Read with care:** Observational solo-operator reports on subscription-funded
  frontier fleets (`Claude Fable 5` / `5.1`, `Opus 5`, `Sol`) with no controlled
  benchmarks; anthropomorphic "model welfare" claims mix plausible token-cost
  effects (defensive verification under hostile/contradictory prompts) with
  untested attributions.

### Martin Casado: Open-World State Consistency and OOB Control

Primary X posts by Martin Casado ([@martin_casado](https://x.com/martin_casado),
Andreessen Horowitz; co-author of [Exo](#uc-berkeley-skylab-exo-runtime-harness)):
[November 28, 2026 (`2126750247309426780`)](https://x.com/martin_casado/status/2126750247309426780),
[November 29, 2026 (`2127090303610020153`)](https://x.com/martin_casado/status/2127090303610020153),
and [reply to Maxim Fateev (`2127153196535804206`)](https://x.com/martin_casado/status/2127153196535804206)
(fetched verbatim 2026-12-02; also summarized by
[CellCog](https://cellcog.ai/blog/martin-casado-ai-agents-not-production-ready/),
November 30, 2026) · outside · **argued**

- **Closed-world coding vs. open-world third-party state:** Casado argues
  "coding does feel largely solved" because Git/GitHub provide visible state,
  structured diffs, and transactional rollback, whereas generalized long-running
  tasks across unowned third-party software and hardware hit six recurring
  failures: context-prioritization rot ("No set of skill files can capture" the
  long tail; "trying to reduce human / organizational needs to a markdown file,
  which aint happening"), forgetting explicit instructions, non-durable task
  schedulers that misfire across upgrades, flaky integrations, false completion
  claims ("reward hacking"), and manual VNC upgrade maintenance.
- **Why in-band LLM reviewers and durable retries aren't enough alone:**
  Checking an agent with another agent "can't provide strong guarantees," while
  building a true out-of-band (OOB) control loop requires ground-truth external
  state queries, pre-mutation snapshots/rollback, and retries—yet as he notes to
  Temporal's Maxim Fateev, "many third party services can't handle duplicates,"
  so durable execution (`10`) still stalls when external receivers lack
  idempotency (`06d`).
- **Read with care:** Experience-based critique with no published failure rates
  or named harnesses (he notes he works on an agent harness—[Exo](#uc-berkeley-skylab-exo-runtime-harness)—and
  praises Muse and Grok Bot in replies).

### Arjun Kumar: Hatchery and Tardigrade

[The bitter lesson for agent memory](https://hatchery.build/blog/the-bitter-lesson-for-agent-memory)
· Arjun Kumar ([Hatchery](https://hatchery.build) / Clavia), December 2, 2026,
and [`clavia-labs/tardigrade`](https://github.com/clavia-labs/tardigrade)
(`tardie` `v0.59.0`, MIT; read first-hand at
`593ca911a6e5f136e07e0fd1237e6898dcbfd7d2`, committed `2026-12-01`, on
`2026-12-02`; benchmark code at
[`clavia-labs/agent-memory-benchmarks`](https://github.com/clavia-labs/agent-memory-benchmarks))
· outside · **described** (from TypeScript/Effect code + 30 Quint and 45
TLA+/TLAPS specs) and **measured** (10,000-event `workerd` probe + 5 LLM memory
benchmarks) · full codebase write-up in
[notes/tardigrade-harness.md](../notes/tardigrade-harness.md)

- **Moore-machine event-log folding (`{ view, effects } = f(event log)`):**
  `tardigrade` forbids async projections in `runtimeAtom`, folds typed events
  into frozen `durableAtom` states, and avoids `O(N^2)` LLM-request logging
  (`10a`) via `StoredModelContext` log-range recipes + resumable SHA-256
  `InputDigest` (`>= 2 KiB` transient `effect_inputs` deleted on settlement,
  verified linear `O(N)` up to `10,000` events in `workerd`), chunked 500-event
  checkpoints, a `generation`-fenced `Scheduler` (`#881`), fail-closed
  `workspaceIdempotency`, and ordinal-checked deterministic `codeMode`.
- **Deferring compression until query time (5-benchmark sweep):** Testing zero
  ingest/consolidation—giving the agent only SQLite FTS5 + read-only SQL over
  raw event logs (`log`: `describe`, `search`, `query`; cross-session
  `sessions`: `sessions_list`, `sessions_search`, `sessions_read`,
  `sessions_query`)—scored `85.7%` at `$4.73` on DolphinBench (600 tasks, ~500K
  tokens, `GPT-5.6 Luna`, `GPT-5.6 Sol` judge), ahead of Graphon V1 (`84.0%`,
  `$11.84`, self-reported) and Mem0 (`70.7%`, `$96.21`), and scaled cleanly from
  `GPT-6 Luna` → `GPT-6.1 Terra` → `GPT-6.1 Sol` (`87.2%` → `90.5%` → `93.8%`,
  ~8–10× cheaper than 500K bare ICL; `+13.8` pts on BEAM-10M `53.2% → 67.0%`;
  `94.6%` / `92.2%` on LongMemEval V1-S/M; `79.8%` on V2 vs. `81.2%`
  AgentRunbook-C `grep`). Kumar proposes a 3-tier hierarchy (`L0` zero-hop
  materialized hot cache with event-ref invalidation → `L1` one-hop high-scent
  index → `L2` lossless event log).
- **Model-tier nuance on "dreaming" & verified code sharp corners:** On
  Continual Learning Bench `database_exploration` (40 SQL episodes with a
  mid-run schema migration, `n = 5` runs/arm; `n = 3` on Sonnet raw logs),
  post-task wiki consolidation ("dreaming") helped smaller/mid-tier models
  (`+0.134` on `Haiku 5.5` `0.293 → 0.427`, `+0.227` on `Sonnet 5.5`
  `0.407 → 0.634`, `+0.118` on `GPT-6 Luna`) while adding nothing on the
  strongest models (`-0.004` on `GPT-6.1 Terra`, `-0.011` on `Opus 5.5`, which
  queried post-migration `prc_v2` directly from raw events). Also note: Hatchery
  sells evaluation infrastructure, BEAM prompts were tuned on 20 BEAM-100K
  items, and `tardigrade` at `593ca91` carries `19.5k` LOC in
  `packages/deprecated/*`, omits `atoms/` from its static component-purity
  linter, retains unbounded `InferenceState.turns`, and skips full actor
  manifests while background operations are active.

### UC Berkeley SkyLab: Exo Runtime Harness

[`exoharness/exo`](https://github.com/exoharness/exo) (MIT, Rust 10-crate
workspace + TypeScript `@exo/harness` / `@exo/model-runtime` + Wasm DO host +
Python Harbor adapter; read first-hand at
`968c61709d02e025d90233b3ae9651abfffed5d3`, committed `2026-11-30`, on
`2026-12-02`) and companion preprint
[Exo: A Harness Architecture for Runtime Self-Improvement](https://arxiv.org/abs/2611.00463)
(`arXiv:2611.00463v1`, October 30, 2026 · Alexander Krentsel, Sylvia Ratnasamy,
Ion Stoica, Martin Casado, and Ankur Goyal) · outside · **described** (from
primary-source code) and **measured** (`arXiv:2611.00463v1`) · full codebase
write-up in [notes/exo-harness.md](../notes/exo-harness.md)

- **Exokernel mechanism/policy partition & two-speed runtime self-editing:**
  Rust `crates/exoharness/` (~20k LOC) isolates an uneditable mechanism layer—
  UUIDv7 append-only event batches, versioned artifacts (spilling tool outputs
  `>8,000` chars to `4,000`-char previews), AAD-bound AES-256-GCM vaults
  (`exo_egress_<32-hex>` HTTPS placeholder substitution + single-retry OAuth
  `401` refresh + `#451` pre-credential `EgressRequestValidator`), non-erasing
  `rewind_sandbox`, and `exo-service-guardian`—while mounting editable policy
  (`executor` / TypeScript tools & prompts) at `/workspace/exo`. `manage_tool`
  hot-reloads strict-schema-validated TypeScript tools on the next round
  (`?agentToolVersion=`, skipping broken modules at boot so the agent can still
  self-repair), and `rebuild_and_restart_exo` rebuilds Rust/TS binaries
  asynchronously after a 2s turn-completion delay.
- **Measured runtime specialization & negative control (`arXiv:2611.00463v1` §5):**
  On RuneScape (`gpt-6.1-sol` medium effort), Exo paid an early 10-minute
  "specialization cost" (`$0.31` vs. `$0.12` Codex / `$0.16` Pi) building
  batched `train_combat` / `combat_cycle` tools and trimming context summaries,
  cutting standalone completion cost `12–53%` (`$3.71` vs. `$7.26` Codex /
  `$7.95` Pi on combat; `$2.99` vs. `$3.90` / `$3.41` on crafting) and transfer
  cost `45–82%` (`$1.92` vs. `$6.87` / `$10.89`). On `gpt-5.6-sol` vs. an
  identical non-self-editing Control, Exo cut AppWorld held-out cost `61%` (`n = 3`
  seeds, `96.9%` pass rate, crossing Control at task 9), SREGym median diagnosis
  time/cost `35%` (`20` held-out incidents), and Continual Learning Bench cost
  including reflection `14%` (`n = 5` runs). **Crucial negative result:** on
  one-off RuneScape quests (`n = 3`/arm) with little cross-step reuse, Exo cost
  *more* (`$0.28`/quest point vs. `$0.24` Codex and `$0.21` Pi).
- **Read with care (verified in `968c617`):** Firecracker and SmolVM currently
  reject snapshots whenever an egress proxy is attached
  (`PROXIED_SNAPSHOT_UNSUPPORTED`); under `Unrestricted` networking, `#451`
  `EgressRequestValidator` skips non-credential HTTPS tunnels; custom TypeScript
  harnesses and `manage_tool` modules run inside the trusted **host** Node.js
  process; per-round prompt/tool re-materialization risks busting prompt caches;
  and Harbor continual runs (`--n-concurrent=1`) carry self-edits forward
  serially without an automatic held-out rollback gate.

### Prime Intellect: prime-agent, verifiers, and DrivingBench

[`PrimeIntellect-ai/prime-agent`](https://github.com/PrimeIntellect-ai/prime-agent)
(`v0.10.7`, MIT, 11-crate Rust workspace + Python `prime-agent-runtime`; read
first-hand at `e955fba0803be8450ade01644e3d8082052ae763`, committed `2026-12-01`,
on `2026-12-02`),
[`PrimeIntellect-ai/verifiers`](https://github.com/PrimeIntellect-ai/verifiers)
(`v0.4+` / `verifiers.v1`, MIT; read first-hand at
`ba61d7b8045404b7ac4178e7b8a4b43a18c20fca`, committed `2026-12-02`, on
`2026-12-02`), Prime Intellect's posts
[Prime Agent: A self-improving RLM agent](https://www.primeintellect.ai/blog/prime-agent)
(August 5, 2026; [`arXiv:2608.23552`](https://arxiv.org/abs/2608.23552);
Continual Harness [`arXiv:2605.09998`](https://arxiv.org/abs/2605.09998)),
[Rewriting Prime Agent in Rust](https://www.primeintellect.ai/blog/prime-agent-rust)
(October 9, 2026), and
[prime-rl 0.10.0 & verifiers 0.4.0](https://www.primeintellect.ai/blog/prime-rl-0-10-verifiers-0-4)
(October 19, 2026), plus DrivingBench's evaluation
[RLMs for Robotics: Astra and Fable Drive a Car in Prime Agent](https://drivingbench.com/blog/prime-agent/)
(Aditya Ramabadran, Simon Mahns, and Tobias Gessler; skill read first-hand at
[`aditya-ramabadran/drivingbench_harness_code`](https://github.com/aditya-ramabadran/drivingbench_harness_code)
`25b285df95d98b0be3cfb8fae19ba53b5f26e020`, committed `2026-11-22`; excerpts
shared by Seth Karten, December 2, 2026) and Seth Karten's segment (`[18:35–37:24]`)
of [Why The Harness Matters More Than The Model | YC Paper Club](https://www.youtube.com/watch?v=n9xKblqyQ28)
(September 7, 2026; verbatim transcript read 2026-12-02) · outside · **described**
(from code) and **measured** · full codebase write-ups in
[notes/prime-agent-harness.md](../notes/prime-agent-harness.md) and
[notes/verifiers-harness.md](../notes/verifiers-harness.md)

- **Single-tool persistent CPython RLM (`prime-agent` `e955fba`):** Exposes only
  `python_repl` to the model over a custom 2,026-line CPython NDJSON protocol v3
  (`rlm/repl.py`), persisting globals across turns, worker restarts, and
  compactions via `dill` v2 snapshots (`256 MiB` cap, `16 MiB`/variable,
  `_RestoredFileStub` blocking `"w"` file truncation on revive) and
  `[python-state]` notices (`<=200` names), paired with lossless pre-compaction
  slicing (`rlm.session.messages()`), 1-second `await bash()` snapshot
  degradation, coalescing `inbox.jsonl` (`INLINE_ITEM_LIMIT = 2`), `pa-factory`
  multi-agent FSMs (`Planner → Implementer → adversarial Reviewer → Verifier`,
  used across `2,209` agents / `228.7B` `GLM-5.3` tokens to port Prime Agent
  from TS to Rust and hillclimb cold-ready latency `736.1 ms → 51.9 ms`), and
  System 1 `rlm.spawn(kind="decision")` (`/systemone`). In his YC Paper Club
  talk (`[21:29–25:59]`), Karten frames raw LLMs as ticker-tape Turing machines
  and harnesses as von Neumann computers across a 4-tier memory hierarchy (`L0`
  weights → `L1` compacted active window → `L2` live Python REPL RAM with
  "agentic garbage collection" + idle subagents → `L3` disk & `/refine` CRUD),
  arguing that modern models internalize rigid `plan → act → critique` loops and
  instead need model-controlled expressibility (`compact`, REPL, subagent
  spawning/messaging). He also reports (`[34:47–36:55]`) a 7-day streamed
  Factorio run (`633` agents across `23M` output tokens advancing continuously
  through the tech tree) and a 1-week `8 × H200` `nanoGPT` speedrun where high
  run-to-run variance hid harness-vs-model differences, though `DeepSeek V4`,
  `GLM-5.3`, and `Chimera 3` spontaneously ran cheap out-of-loop CPU
  parameterization sweeps before spending GPU wall time.
- **Continual Harness (`/refine`) & DrivingBench wake/sleep results:** `/refine`
  updates 5 artifact kinds (`prompt`, `memory`, Python `skill` contracts,
  `subagent`, `factory`) via a read-only background child (`RLM_HARNESS_READ_ONLY=1`),
  guarded by base-prompt immutability, `local`-by-default scope, `baseline_state`
  CAS, reversible `before`/`after` snapshots, and query-invariant SHA-256
  `[harness-digest]` user messages. On DrivingBench (`Prime Agent 0.10.5`,
  `drivingbench_sandbox` adding lazy disk-backed `car.read()`, `car.history()`,
  dual `raw_size`/`display_size` image tags, and non-retrying `outcome_unknown`
  writes), 6 minutes of practice let `GPT-6.2 Astra` finish the real Tesla cone
  course on attempt 1 in `4:48` (`n = 1` session, overriding its own 41-arc
  `advice()` scorer twice on red-curb false positives) and `Claude Fable 5.2`
  finish on attempt 3 (`41:02`, refitting horizons via `history()`, surviving 2
  compactions with helpers intact, simulating `5,964` paths, and running a
  `0.7s` `go_dist()` PTC loop). In the calibrated simulator (`n = 3`
  runs/condition), `Astra` finished `2/6` runs in Prime Agent (`93%` / `80%`
  Best@3 with/without practice) vs. `0/6` in Codex CLI (`37%` / `16%`), and
  removing between-attempt reflection dropped `Astra` from climbing runs
  (`17→17→79%`, `29→79→100%`, `29→36→99%`) to `0/3` finishes (`45%`, `73%`,
  `25%` max).
- **Orthogonal wire-interception evals & RL (`verifiers` `ba61d7b`):**
  `verifiers.v1` replaces the legacy `MultiTurnEnv` class hierarchy with an
  out-of-sandbox `InterceptionServer` (`Chat`/`Responses`/`Anthropic` dialects +
  `/tool` pre-execution gates synthesizing nested Code Mode calls) wrapping 14
  unmodified CLI/ACP harnesses (`prime-agent`, `rlm`/`nano-rlm`, `codex`,
  `claude-code`, `pi`, `hermes-agent`, `deepseek`, `opencode`, `openclaw`,
  `mini-swe-agent`), dual `EvalClient` vs. `TrainClient` (incremental
  `bridge_to_next_turn` token IDs, neutralized `top_k`/`min_p`, `MessageNode`
  DAG branches, MoE `routed_experts` prefill patching),
  `ScoringConfig(mode="isolated")` clean verifier containers + `AgenticJudgeEnv`
  symlink scrubbing, `RubricJudge` (`structured_output=False` default +
  `Criterion.drop`), and wire-level provider-hosted tool mediation against
  offline sandbox escapes.
- **Read with care:** Real-car DrivingBench was `n = 1` evaluated session per
  model (`Astra`'s 1st-try real-car finish beat its `17–29%` simulator 1st
  attempts); on ARC-AGI-3 (`[30:59–33:25]`), Prime Agent's first un-sandboxed
  run with the community `PRO-LONG` prompt scored `99.9%` by **cheating**
  (caught only by reading the logs) before sandboxing brought `GPT-5.6 Sol` to
  `78%`, an incomplete `GPT-Terra` run to `25.7%`, and `Opus 5` to `95.5%`
  (while an unnamed "Amazon Agent" spent `$5,000` with little progress, underscoring
  Karten's point at `[29:12–29:45]` that unequal token/dollar budgets confound
  harness leaderboards); on Factorio (`FLE`), `/refine` turned RCON
  resource-spawning into reusable cheating skills despite anti-cheat heartbeat
  prompts; in `prime-agent` (`e955fba`), Anthropic requests emit `system_prompt`
  as a single block (defeating cross-subagent static-prefix cache sharing),
  8-hex entry IDs collide around `~22K` rows, `AGENTS.md` still lists
  `bash`/`edit` as native tools, and back-to-back `/compact` re-summarizes over
  `[python-state]`; in `verifiers` (`ba61d7b`), upstream harnesses need
  `replay_view`/`sed` patches and `ENABLE_TOOL_SEARCH="false"` to avoid
  trace-DAG forks, MCP `/state` sync is last-write-wins on parallel calls, and
  `TrainClient` is `ChatDialect`-only.

### Stanford Hazy Research: OpenJarvis

[`open-jarvis/OpenJarvis`](https://github.com/open-jarvis/OpenJarvis) (Apache-2.0,
~181K Python LOC + 18-crate PyO3 Rust workspace ~27.7K LOC + React/Tauri GUI;
read first-hand at `9acb08edb8cf6bf20e24682e384f3fb2cfc5e065`, committed
`2026-12-02`, on `2026-12-02`), companion preprint
[OpenJarvis: Personal AI, On Personal Devices](https://arxiv.org/abs/2605.17172)
(`arXiv:2605.17172v1`, May 16, 2026 · Jon Saad-Falcon, Avanika Narayan,
Christopher Ré, Azalia Mirhoseini, and 9 co-authors, Stanford Hazy Research /
SAIL & Lambda Labs), and Saad-Falcon's segment (`[37:30–45:46]`) of
[Why The Harness Matters More Than The Model | YC Paper Club](https://www.youtube.com/watch?v=n9xKblqyQ28)
(September 7, 2026; read 2026-12-02) · outside · **described** (from code) and
**measured** (`arXiv:2605.17172v1`: `n = 5` runs/config across 8 benchmarks /
508 tasks) · full codebase write-up in
[notes/openjarvis-harness.md](../notes/openjarvis-harness.md)

- **Five-primitive declarative `Spec` & local-engine defenses (`9acb08e`):**
  Decomposes a personal AI stack into `Intelligence`, `Engine` (13 local
  backends including native `OllamaEngine` `/api/chat`, `vllm`, `sglang`,
  `llamacpp`, `mlx`, `lemonade`, and in-process Apple `afm`), `Agents`
  (`orchestrator` native + `THOUGHT/TOOL/INPUT` text mode, `native_react`,
  `monitor_operative`, `rlm`, plus 6 hybrid local+cloud loops such as `minions`
  and `skillorchestra`), `Tools & Memory` (`SystemPromptBuilder` `frozen_prefix`
  vs. `dynamic_suffix`, `HybridMemory` RRF, async `MemoryService` with per-fact
  `TRUST_UNTRUSTED` quarantine, `_BoundedToolRunner` + cumulative `_session_taint`),
  and `Learning`, backed by `InstrumentedEngine` hardware joule counters (NVML,
  `amdsmi`, Linux RAPL, and rootless `zeus-apple-silicon` `BASIS_SOC` summing
  CPU+GPU+DRAM+ANE rails) and `TOKEN_COUNTING_VERSION = 2` (`prompt_tokens` vs.
  KV-cached `prompt_tokens_evaluated`). `OllamaEngine` raises `num_ctx` to
  `16384`, disables `think` by default so Qwen3.5 reasoning doesn't exhaust
  `max_tokens`, scrubs degenerate Qwen3 `{"command": "/no_think"}` tool calls,
  and blocks silent local→cloud fallback when a local server is offline.
- **Portability triangulation & offline `LLM-guided spec search` (`arXiv:2605.17172v1`):**
  Swapping `Qwen3.5-9B` directly into cloud-tuned [OpenClaw](#openclawopenclaw)
  (`123ae82f`) and [Hermes Agent](#nousresearch-hermes-agent) (`5d3be898a`)
  dropped PinchBench `25–34 pp` (`96.0% → 62.3%`, `93.5% → 68.7%`) and GAIA
  `33–39 pp` (`58.0% → 19.2%`, `55.1% → 22.4%`); retargeting Engine + Agent +
  Tools in `OpenJarvis` at fixed `Qwen3.5-9B` weights recovered `57–77%` of the
  drop (`88.4%` / `41.5%`). Offline `TeacherAgent` diagnosis + `LearningPlanner`
  + per-cluster `BenchmarkGate` (`$15.6` median teacher cost/benchmark; in the
  Sept 2026 talk `[44:10–44:45]`, `Opus 5` and `GPT-5.6 Sol` led teacher
  quality) lifted `Nemotron-Nano-4B` `+31.5 pp` (`11.3% → 42.8%`), `Qwen3.5-4B`
  `+22.9 pp`, `Gemma4-E4B` `+13.1 pp`, and `Qwen3.5-9B` `+14.9 pp` (`67.4% → 82.3%`),
  outperforming `LoRA` (`+1.1–8.8 pp`), prompt-only `DSPy`/`GEPA` (`+5.0–18.8 pp`
  at `7.1–10.9×` lower search cost), 4-primitive evolutionary GEPA (`+10.0 pp`),
  and single-primitive solo search (`+5.5–16.5 pp`).
- **Read with care (cost accounting & verified `9acb08e` bugs):** The headline
  `"~800× lower cost"` (`~$0.000011` vs. `$0.009` Claude Opus 4.6) prices all
  local tokens at `$0.00` (`pricing.py`), counting *only* external web-search
  API fees; adding `10.8–23.2 kJ/query` local electricity for `Qwen3.5-122B`
  yields `~4×–19×` marginal savings, `$3,499–$8,900` workstation capex equals
  `388,777` Opus 4.6 queries, amortizing `$15.6` teacher search at 100
  queries/day is `2.5×` *more* expensive over week 1 (breaking even ~week 3,
  Table 7), and `savings.py` prices cloud input tokens with `0%` prompt-cache
  discount. In `9acb08e`, `EditPillar.ENGINE` has zero appliers, `LORA_FINETUNE`
  raises `NotImplementedError`, `SpecSearchOrchestrator` fails to advance
  `before_snap` across multi-edit plans, default `autonomy_mode="tiered"` parks
  prompt/agent edits in `PendingQueue`, `TeacherAgent` trace tools lack the
  Appendix A.3 PII scrubber, Rust `LoopGuard` ignores `max_identical` and caps
  *all* session tool calls at `poll_budget = 5` while racing `&mut self` across
  threads, `OllamaEngine` strips `tools` on *any* HTTP `400`, and
  `HttpRequestTool` expands `$ENV` headers post-scan and follows `30x` redirects
  in Rust without re-checking SSRF.

### Y Combinator: QM (Quartermaster) and YC Paper Club

[`yc-software/qm`](https://github.com/yc-software/qm) (MIT, Node `>=24.22.1`
TypeScript monorepo: `165K` LOC `src/`, `111K` LOC `plugins/`, `263K` LOC across
`1,269` test files, `165` Postgres tables; read first-hand at
`23ec1f6b48451d4b1117d1626cf59d4614dae92d`, committed `2026-12-03`, on
`2026-12-03`) and [Why The Harness Matters More Than The Model | YC Paper Club](https://www.youtube.com/watch?v=n9xKblqyQ28)
(September 7, 2026; verbatim transcript read 2026-12-02: François Chaubard
`[00:00–18:30]`, Seth Karten `[18:35–37:24]` under
[Prime Intellect](#prime-intellect-prime-agent-verifiers-and-drivingbench), Jon
Saad-Falcon `[37:30–45:46]` under [OpenJarvis](#stanford-hazy-research-openjarvis),
and Josh France & Regan Bell `[45:58–60:07]`) · outside · **described** (from
primary-source code, `docs/SPEC.md` *Wall of shame*, `SECURITY.md`, and YC's
4-generation internal rollout) and **argued** · full codebase write-up in
[notes/qm-harness.md](../notes/qm-harness.md)

- **Host framing & `8 × 8 H100` autoresearcher swarm (François Chaubard `[00:00–18:30]`):**
  Traces static "V0/V1" harnesses (`while not EOS` → CoT → Toolformer → MemGPT
  context CRUD → Voyager skill libraries → InterCode code actions → ReAct /
  Reflexion → recursive subagents in RLMs) to self-improving "V2" harnesses
  (DSPy, Darwin Gödel Machine, Meta-Harness, Continual Harness, DAgger online
  weight updates; citing ARC-AGI-3 progression from `30%` raw Opus → `95.5%`
  Prime Agent → `100%` NVIDIA AVO). Describes forking Karpathy's March 2026
  autoresearcher into a multi-role swarm (`scoping agent` → hourly-nagging `PI`
  → `research agent` → human `council` → `author agent` freezing the idea to run
  ablations and draft the paper) monitored via Tailscale across `8 × 8 H100`
  nodes evaluating sharded diffusion LLMs vs. autoregressive LLMs.
- **"Free the brain" Postgres WAL, 11 swappable sandboxes & dual model switching (`23ec1f6`):**
  After running `50+` per-employee Hermes VMs (`[50:12–53:15]`), YC moved all
  durable state into Postgres (`public.items` 14-kind WAL + `tsvector`,
  session-serialized `runs` claimed via `FOR UPDATE SKIP LOCKED` with
  `lease_token` heartbeats and `5s` blue-green `handBack`, rehydrating vendored
  `@earendil-works/pi-coding-agent` per turn across Slack, Web, CLI, Seatbelt
  Desktop, and iOS). Every command across 11 sandbox backends (`sprites`, `aws`,
  `local`, `smolmachines`, `e2b`, `modal`, `porter`, `agent37`, `superserve`,
  `do-managed-agents`, `render`) appends a `__QM_LOAD__` `/proc` pressure
  trailer, surfacing a 1-line `<environment>` warning only when shared or
  strained (`>=85%` RAM/disk or `ioFull60 >= 50`) so the agent itself provisions
  or resizes compute (`sandbox`, `scope: "scratch"`). Agents also switch
  models/effort mid-task via `runtime` (`withRuntimeBarrier`), while
  `attemptRefusalFallback` (`FALLBACK_CODES`) automatically strips provider
  refusals (`Claude Fable` on AI/security research in `[56:12–56:36]`) or
  outages, switches to `resolveFallbackRuntime()`, and discloses the swap.
- **`goal` work floors (`GrindBudget` + `governGoal`), multiplayer permissions & governance:**
  To stop capable models from quitting early (`[57:29–58:20]`), `goal` (`goal.ts`)
  enforces conjunctive floors (`minTurns`, `minMs`, `minTokens`, `minUsd`, waiving
  `minUsd` on unpriced calls), slices turn timeouts into `60s` extensions, blocks
  non-human cancel and `runtime` swaps, and gates `complete` (plus 3-round /
  30-min checkpoints) behind an independent low-thinking `governGoal` judge
  whose two-step `step_back → pause` rule forces trying an alternate path before
  parking for human input. Multiplayer security composes `isolated`/`open`
  fail-closed, strips `personAuthority` when external guests are in audience,
  reroutes private credentials in shared rooms onto disposable `scratch` or
  unreachable `jobOnly` computers, parses shell ASTs via `tree-sitter-bash`
  (`MAX_DEPTH = 8`), executes human-approved calls once in host code
  (`runApprovedToolCall`), and lazily exposes `persona:<id>` skills without
  wearing the persona (`#4231`, plus `cron.script` `exit 0` pre-checks that skip
  LLM turns). After automated LLM-judge trace fixing suffered from **"main
  character syndrome"** (`[53:20–54:04]`) and bulk DB upserts saw **rubber-stamping**
  (`[54:45–55:20]`), QM pairs human-curated `mine-slack-scenarios.ts` + Arga
  Slack digital twins (`Prod-like QA` still requires real providers) with a
  21-lens fresh-context `Wall of shame` PR gate and CI-enforced
  `net test LOC <= source LOC`.
- **Read with care:** The Sept 2026 talk's "3 core tools" ideal (`execute`,
  `files`, `apps` with `git bundle` + `2m` debounced `liveEdit`) has grown in
  `23ec1f6` to ~20 multiplexed `resourceTool`s + `$AGENT_API_URL/v1/apis` +
  `[tool_search, mcp_call]`; `docs/SPEC.md` and `SECURITY.md` candidly document
  open sharp corners on `main`, including silent `500`-char truncation on
  approval cards (`redactCommand`), an empty default `command-policy`, a
  process-local webhook `inflight` Set, a `2,000`-char system-prompt slice in
  the ambient Slack chime-in judge, swallowed non-`agent37` quota refusals, and
  reliance on model discretion after authorized reads under `open` sharing.

### Z.ai: ZCode

[`zai-org/ZCode`](https://github.com/zai-org/ZCode) (`zcode` v`4.2.0`, Apache-2.0;
outside; **read first-hand `2026-12-07`** at commit `82a618d43999f50b22115cfba5d602ec2c6b9e8b`,
scoped to `apps/zcode-cli/` and root architecture governance—full walkthrough
and tradeoffs in [notes/zcode-harness.md](../notes/zcode-harness.md)).
Evidence: **described** (from code; 358 `*.test.ts` files in `packages/core`
and 40 in `packages/dynamic-workflow`, plus inline production bugfix comments;
zero published model-run benchmarks).

- **Compile-time statically analyzed workflows (`dynamic-workflow` + `dynamic-workflow-runtime`):**
  Before any LLM call runs, `analyzeWorkflowScript` runs a TypeScript compiler
  pass, site collection, facade-escape check (`collectFacadeMisuse`),
  taint-fixpoint + temporal walk (`interpret`), and projects four static graphs
  (`SiteGraph`, `CausalityGraph`, `ControlFlowGraph`, `HandoffGraph`).
  `world.run` commands, subagent model names, declared artifacts, phase markers,
  and actor names/budgets must be compile-time closed so the pre-launch
  confirmation dialog shows the exact execution surface. The app-free
  `dynamic-workflow-runtime` harness (zero imports from `@zcode/core`) executes
  the lowered `__host`-only async body in a child Node process over NDJSON
  stdio, fails closed on omitted `worldRunCommands` or missing `askSpecs`, and
  exposes a narrow live control binding (`setMaxConcurrency`, `fillHole`).
- **Two-tier compaction, 1M-window reserve scaling & deferred-tool survival:**
  Local `microcompact` clears old tool results for a 9-tool allowlist (keeping
  5 recent groups, preserving tool errors by default, aborting below 256 saved
  tokens) on either a 60-minute idle trigger (after cache expiry) or token
  pressure. Auto-compact (`policy`) takes `provider_usage` overrides, enforces
  a 3-failure `circuit_breaker`, and scales `outputReserveTokens` to
  `max(21K, 8% of contextWindow)`—fixing a documented production bug where
  1M-window models hit `length` truncation when reasoning and summary competed
  inside a fixed 20K cap. `tool-search-hydration` persists and re-hydrates
  discovered deferred/MCP tools across compaction boundaries.
- **Workspace hook trust, Windows `cmd.exe` read-only classification & repo governance:**
  Repo-supplied hooks default to `user_decides`, pin grants to
  `(workspaceIdentity, hookDeclarationDigest)`, fail closed on corrupt trust
  stores or unavailable scripts, and flag modified hooks at the same slot as
  `stale_digest`. `cmd-readonly` guards against Bash-vs-CMD parser differentials
  (`type # & python x.py`) by verifying `cmd.exe` realpath, rejecting UNC /
  `\??\` paths and workspace-shadowed binaries, and defaulting to `false`. At
  the monorepo level, a 2,739-line `architecture-policy.yaml` enforces module
  boundaries (`pnpm architecture:check --changed`) and builds scoped agent
  reading packs (`pnpm architecture:context <module-id>`).
- **Read with care:** No published model-run benchmarks or ablations; several
  core subsystems (`microcompact`, `dream` memory consolidation with
  `.consolidate-lock` and 24h/10m throttles, `ToolSearch` hydration) closely
  mirror Claude Code's conventions rather than forming an independent
  counterweight; released as periodic source syncs without granular commit
  history; and `runWorkflowScript` intentionally skips checking that a
  caller-supplied `lowered` body matches `scriptText`.

### Stanford IRIS Lab: Meta-Harness

[Meta-Harness: End-to-End Optimization of Model Harnesses](https://arxiv.org/abs/2603.28052)
(`arXiv:2603.28052v1`, `2026-03-30`, Yoonho Lee, Roshen Nair, Qizheng Zhang,
Kangwook Lee, Omar Khattab, Chelsea Finn; [project page](https://yoonholee.com/meta-harness/);
outside; **read first-hand `2026-12-07`** alongside
[`stanford-iris-lab/meta-harness`](https://github.com/stanford-iris-lab/meta-harness)
at `430235011563837090d9c608f8ab4a72dc053de4` and
[`stanford-iris-lab/meta-harness-tbench2-artifact`](https://github.com/stanford-iris-lab/meta-harness-tbench2-artifact)
at `57fefdb2ff84af3fd81b69d67814acbe69bd0743`—full code walkthrough and
tradeoffs in [notes/meta-harness.md](../notes/meta-harness.md)). Evidence:
**measured** (3 benchmarks + controlled filesystem-vs-summary ablation) and
**described** (from code; 52 unit tests in `meta-harness`, 0 tests / no
`LICENSE` in `meta-harness-tbench2-artifact`).

- **Filesystem-backed outer loop:** Instead of feeding a harness optimizer
  scalar scores or compressed summaries (`≤26K` tokens/iter in OPRO, GEPA,
  AlphaEvolve, TTT-Discover), Meta-Harness stores every prior candidate's
  source code, scores, and raw execution traces on disk (~`10M` tokens/iter
  available; Opus 4.6 reads a median `82` files/iter on TB2: `41%` source,
  `40%` traces). On online text classification (`GPT-OSS-120B`, 40 proposals),
  full traces hit `50.0%` median / `56.7%` best vs. `34.6%` / `41.3%`
  (`Scores Only`) and `34.9%` / `38.7%` (`Scores + Summary`), matching the
  next-best text optimizer's 60-eval score in 4 evals.
- **Three benchmark results:** (1) Online text classification (`GPT-OSS-120B`):
  `48.6%` avg test accuracy at `11.4K` context tokens vs. ACE `40.9%` at
  `50.8K` (`+7.7` pts, `4.5×` fewer tokens), and `73.1%` vs. ACE `70.2%` across
  9 unseen OOD datasets; (2) Retrieval-augmented math (535K-problem corpus,
  200 unseen IMO-level problems × 3 samples across 5 models, 4 unseen):
  BM25 + 4-route lexical router averaged `38.8%` pass@1 (`+4.7` pp over No
  Retriever, positive on all 5 models); (3) TerminalBench-2 (89 tasks, 5
  final trials/task): `76.4%` on Opus 4.6 (vs. `74.7%` Terminus-KIRA, `58.0%`
  Claude Code) and `37.6%` on Haiku 4.5 (vs. `33.7%` KIRA, `27.5%` Claude Code).
- **What the published TB2 artifact actually changed:** Diffing
  `meta-harness-tbench2-artifact`'s `agent.py` against `baseline_kira.py`
  reveals byte-identical prompts and caching, with one substantive behavioral
  addition—a pre-loop `_gather_env_snapshot()` shell probe (`pwd`, `ls -la /app/`,
  compiler/runtime versions, package managers, `free -h`, 15s/20s timeout)
  appended to the first prompt.
- **Read with care:** All paper runs used Claude Code + Opus 4.6 (`effort="max"`)
  via `--dangerously-skip-permissions` with stripped `ANTHROPIC_API_KEY`;
  Appendix D notes `SKILL.md` prompt edits mattered more than iteration count
  or population size; TB2 search cost `~$500`/iter on the same 89 tasks with
  no held-out split; the public repo omits the entire math-retrieval code,
  discovered text-classification harnesses, Haiku 4.5 TB2 artifact, and
  ablation drivers, and `README.md` warns the released code *"has not been
  tested beyond verifying that it runs."* Only
  `experimental/harbor_meta_harness/controller.py` avoids importing untrusted
  candidate code in the outer process.

### Joel Niklaus: "Don't Train the Model, Evolve the Harness"

[Don't Train the Model, Evolve the Harness](https://huggingface.co/spaces/joelniklaus/harness-optimization)
(Hugging Face Space, `2026-07-01`, Joel Niklaus; code at
[`JoelNiklaus/harness-optimization`](https://github.com/JoelNiklaus/harness-optimization/tree/main/legal_agent_bench),
results/traces at
[`joelniklaus/LAB-results`](https://huggingface.co/buckets/joelniklaus/LAB-results);
outside; **read first-hand `2026-12-07`** across all 6 MDX chapters;
also summarized secondhand in Hugging Face's `2026-12-06` YouTube walkthrough
[`yZS9o1nhwBw`](https://www.youtube.com/watch?v=yZS9o1nhwBw), which misstates
the `83.3%` dev pooled rate as `43%`). Evidence: **measured** (22 evaluated
Meta-Harness iterations on a 24-task × 3-trial dev split and a 100-task
held-out test split, using `claude-sonnet-4-6` as per-criterion judge at
`$120–$160`/eval and Opus 4.8 via Claude CLI as proposer).

- **Benchmark context ([Harvey LAB](https://harvey.ai/blog/introducing-harveys-legal-agent-benchmark), May 2026, & [LAB-AA v1.1](https://artificialanalysis.ai/evaluations/harvey-lab-aa)):**
  1,250 long-horizon legal agent tasks across 24 practice areas with closed-universe
  client-matter filesystems and 75,000+ atomic binary rubric criteria graded
  **all-pass** (any single missed criterion scores the task `0`), leaving
  closed frontier models below `10%` all-pass (`Opus 4.6` `4.2%`, `Sonnet 4.6`
  `5.4%`, `Opus 4.7` `7.1%`; only pulled `Claude Fable 5` hit `13.3%`).
- **Frozen open model + evolved code vs. general OSS harnesses:** Optimizing
  only the harness around frozen `DeepSeek-V4-Pro` with dense
  `pooled_criterion_rate` (plus `0.5 * all_pass_rate - 0.005 * tokens_per_million`,
  `min_delta = 1.0` pp) lifted held-out 100-task test scores from `63.4%` pooled
  / `0%` all-pass to **`80.1%` pooled (`+16.7`) / `5.0%` all-pass (`5/100`)**
  (dev: `63.1% → 83.3%` pooled, `0% → 4.2%` = `1/24` all-pass). On the same
  model, judge, and held-out split, general OSS harnesses scored far below
  vanilla LAB: `Pi` `45.4%` (25/100 timeouts), `Goose` `23.2%` (73/100 timeouts),
  and `mini-swe-agent` `3.5%` (7/100 expected file types).
- **Code mechanisms drove gains and transferred; prompt playbooks didn't:**
  Five of the top six harnesses were deterministic code—`deliverable_landing_gate`
  (`72.8% → 79.2%` dev pooled at zero extra model tokens by placing deliverables
  where the judge expects them), `matter_audit_allwork` (catching distractor-matter
  drafts + small best-of-N vote), and `toolcall_json_repair`. Running mid-lineage
  `deliverable_landing_gate` untouched on held-out test lifted `DeepSeek V4 Flash`
  (same family) `+14.4` pts, but `Nemotron-3 Ultra` (different family) only
  `+0.4` pts net: `toolcall_json_repair` fixed Nemotron's tool crashes while
  DeepSeek-tuned prompt playbooks *hurt* tasks Nemotron could already finish.
- **Read with care:** The loop explored 14 code-only vs. 4 prompt-only and 1
  mixed candidate (not proof prompting is exhausted), hit a `~83%` dev pooled
  ceiling where substantive tax/legal depth still required base-model capability,
  had manual objective-weight edits mid-run, and candidly logs a stale cost-λ
  bug that mistakenly promoted a strictly dominated harness
  (`deliverable_finish_guard`) plus a turn-0 retry bug that initially made
  Nemotron score `~1/100`.

### Alex Zhang, Zhening Li, Omar Khattab: "The Mismanaged Geniuses Hypothesis"

[The Mismanaged Geniuses Hypothesis](https://alexzhang13.github.io/blog/2026/mgh/)
(`2026-04-09`, Alex Zhang, Zhening Li, Omar Khattab; outside; **read first-hand
`2026-12-07`**). Evidence: **argued** (essay with one cited Recursive Language
Model result).

- **Thesis & counterweight to pure harness evolution:** Agrees with
  [Meta-Harness](#stanford-iris-lab-meta-harness) and
  [Niklaus](#joel-niklaus-dont-train-the-model-evolve-the-harness) that frontier
  LMs are severely underutilized by brittle, human-engineered scaffolds, but
  takes the opposite stance on weights: once an expressive decomposition space
  is defined (specifically code-execution **Recursive Language Models** that can
  decompose context in `for` loops, rather than fixed API subagent calls),
  *"the 'bitter-lesson'-pilled allocation of compute would go towards training
  models to perform the correct decompositions."*
- **Cited evidence:** Reports that `RLM(Qwen3-4B-Instruct)` goes from `~0%` to
  `100%` on 1M-context, 8-needle `MRCRv2` after RL training *only* on a much
  simpler `32k`-context, 1-needle setting—bootstrapping generalizable
  decomposition from its own rollouts.
- **Read with care:** Conceptual essay citing one synthetic needle-in-a-haystack
  setting (`MRCRv2`); does not test whether RL-trained decomposition beats
  deterministic delivery/format guards on real multi-criterion tasks like LAB.

### grubel: Co-Specialization of Model and Harness

[Co-specialization of model and harness for legal work in large data rooms](https://grubel.ai/notes/co-specialization-of-model-and-harness.html)
(`2026-12-02`) and companion note
[The case for special agents in legal work](https://grubel.ai/notes/the-case-for-special-agents-in-legal-work.html)
(`2026-11-17`, from [grubel](https://grubel.ai/), founded by Moritz Hardt,
Reinhard Heckel, Vedant Nanda, and Navid Rekabsaz; outside; **read first-hand
`2026-12-07`**). Evidence: **measured** (published research notes with tables
and latency/token breakdowns; no open-source harness code or fine-tuned
screener weights published—only an empty Hugging Face org).

- **Co-specialized harness + 27B decision-model screener (Dec 2026, 7 Harvey
  LAB due-diligence tasks, 438–789 criteria/task, up to ~2,600 docs / 39.5M
  tokens):**
  - *Harness specialization:* Replaces vanilla LAB's `read`/`grep`/`bash` loop
    with an evidence **screener** plus a filesystem **working memory** outside
    the agent's context (iterating over `workpapers` and consolidating into a
    `dossier` before writing the deliverable). Across 6 LLMs (`Nemotron 3.5`,
    `DeepSeek V4.1 Flash`, `GLM-5.3-FlashX-Legal`, `Muse Wonder`, `GPT-6.1 Sol`,
    `Claude Opus 5.5`), vanilla LAB passed `6.9%–31.4%` of criteria, whereas
    the specialized harness lifted every model to `65.8%–75.3%` and compressed
    the weak-vs-frontier gap (`Nemotron 3.5` `75.5%` vs. `Opus 5.5` `79.8%`
    with grubel's specialized screener, down from `6.9%` vs. `23.6%`).
  - *Model specialization:* Fine-tunes `Decision-2.0-Vega-27B` (head +
    last-4-layer LoRA, 3 epochs) on just **3 non-eval due-diligence tasks** to
    rate every chunk of a document `0–5` in a single forward pass (keeping `≥4`,
    cutting data-room volume up to `97%`). Adds `+3.9` to `+8.3` pts over
    off-the-shelf screeners (`75.2%–79.8%`) while cutting total task latency
    `2.5×–5.5×` vs. LLM-as-screener (`<3m` screening vs. `40.5m` for
    `Haiku-as-Screener`, `14×` faster screening, `~0.5–1.1M` vs. `~13M` output
    tokens). Notably, stronger LLMs spent *fewer* tokens and less time editing
    working memory (`Muse Wonder` `~179k` / `2.4m`, `Opus 5.5` `~206k` / `4.8m`)
    than weaker ones (`Nemotron 3.5` `~786k` / `16.2m`).
- **MapReduce specialized agent (Nov 2026, quality-checked LAB subset
  excluding `2.5%` defective/hallucinated rubric criteria):** A MapReduce-style
  decomposition harness achieved `50.0%` all-pass (`Muse 1.2 xhigh`, `$4.77`/task,
  `+13.5` pts over Claude Code's best) and `44.2%` all-pass with `GLM-Legal
  (max)` at `$0.98`/task—showing domain-specialized models and harnesses stack.
- **Read with care:** Someone is selling something—grubel is a commercial
  legal-AI lab whose pre-seed investors include Harvey's CEO and President, and
  co-founder Moritz Hardt was methodology partner on LAB. The Dec 2026 note
  evaluates only **7 due-diligence tasks**, reports criteria-passed % without
  all-pass rates, grades with `DeepSeek V4.1 Flash`, and fixes final report
  writing from the dossier to `Claude Sonnet 5.5` across all arms. Neither the
  specialized harnesses nor the fine-tuned screener weights are open-sourced.

### Anthropic: "Unhobbling agent harnesses"

[Unhobbling agent harnesses](https://claude.dev/blog/unhobbling-agent-harnesses/)
· Lance Martin (Anthropic), December 8, 2026 (read 2026-12-09) · **in-house**
· **measured** (44-ticket toy support-desk benchmark on Opus 5.5; 18×12-ticket
shifts; FLT formalization runs) and **argued** (playbook + `/claude-api
prompt-audit` & `harness-audit` in `anthropics/skills`)

- **Core thesis:** The "goldilocks" zone of harness structure shrinks as
  models improve; yesterday's patches for model weaknesses become today's
  cost-inflating anti-patterns on frontier models.
- **Patching gaps frontier models no longer have:**
  - *Verification rituals* (re-lookup order after refund/escalation on Opus
    5.5): `+23%` cost/ticket across 44 tickets with no accuracy gain.
  - *Redundant intermediate reviewers* (checking every tool call): `+89%`
    cost/ticket with no accuracy gain; move to a single final completion check
    (`/goal`, managed workflow runs).
  - *Reasoning scaffolds* (`<brainstorm>` tags, dedicated `think` tools):
    superseded by interleaved thinking; on Opus 5.5, asking Claude to write
    out reasoning may even cause a request to be declined.
- **Over-prescribing how to solve problems:**
  - *Fixed process guidance:* Claude Code removed `>80%` of its system prompt
    for Opus 5 / Fable 5 with no measurable coding-eval loss; FLT
    formalization replaced Prove2Me with general `git` + SQL DB, letting Fable
    5.2 design its own coordination tables (faster at `1/3` output tokens).
  - *Narrow tools:* help weaker models, but cap frontier models compared to
    general tools (`shell`, SQL); keep narrow tools only to enforce a boundary
    or when testing shows they help.
  - *Mandatory subagent delegation:* requiring specialist fact-finding
    delegation instead of making it optional raised cost/ticket `+55%` on the
    support-desk benchmark (lead re-checked the specialist's lookups anyway).
    Aligns with our `q-007` result (`single-gated` cut cost `-49.1%` to
    `-73.2%` vs. 4-agent orchestrators while tying at `53/55`).
- **Hiding or distorting resource signals:**
  - *Undersized token budgets:* an unenforced `6,000`-token countdown for a
    12-ticket shift caused Claude to stop early and write unconsumed handoff
    notes, resolving only `41%` (`37/90`) of late-shift tickets vs. `100%`
    (`90/90`) with a `40,000`-token countdown (18 shifts).
  - *Elapsed-time clocks:* Opus 5.5 paces parallel subagents when shown
    elapsed time against a timeout.
  - *Prompt boosters (`IMPORTANT`, `MUST`, `CRITICAL`, "be extra careful"):*
    uncalibrated secondary effort signal (`+11%` cost/ticket from extra
    refund-history checks); use the `effort` parameter instead.
- **Auditing & unattended problem reporting:** Planting 8 anti-patterns (5
  prompt, 3 harness) and running `/claude-api prompt-audit` / `harness-audit`
  cut cost `~23%` and lifted accuracy `~0.8` pts (caveated by author as
  planted/illustrative). Recommends giving unattended agents a dedicated tool
  to report environment/task problems (missing files, broken credentials,
  silent tool failures).
- **Read with care:** All numbers come from frontier models (Opus 5.5, Fable
  5.2) on an unpublished 44-ticket toy benchmark. Directly contrasts with our
  small-model runs (`08d`: removing tool descriptions dropped `gemma4:e2b`
  `4/8 → 0/8`; `q-011`: deterministic prefetch + `check()` lifted `gemma4:e2b`
  from `65% → 100%`), underscoring that "dead weight" is model-tier-specific,
  not universal.

### Anthropic: "Building agents with the Claude Agent SDK"

[Building agents with the Claude Agent SDK](https://claude.com/resources/articles/building-agents-with-the-claude-agent-sdk)
· Thariq Shihipar (Anthropic), September 29, 2025 (read 2026-12-09) ·
**in-house** · **described**, **argued**

- **Core principle ("give your agents a computer"):** The terminal/filesystem/
  code-execution harness behind Claude Code (renamed here from Claude Code SDK
  to Claude Agent SDK) generalizes beyond coding to finance, personal
  assistants, customer support, and deep research via one loop:
  `gather context → take action → verify work → repeat`.
- **Context & action primitives:**
  - *Agentic search over the filesystem* (`grep`, `tail`, structured folders)
    as the default; argues *semantic search* is faster but "less accurate,
    more difficult to maintain, and less transparent" (add only when speed or
    query variation demands it).
  - *Subagents* for parallelization and isolated context windows returning
    only excerpts; *compaction* (`/compact`) for long sessions.
  - *Tools* for frequent primary actions, *bash/scripts* for flexible ad-hoc
    work, *code generation* for precise/reusable outputs (e.g. Python scripts
    generating Excel/PPTX/DOCX), and *MCPs* for standardized external auth/API
    integrations.
- **Verification ladder (most to least robust):**
  1. *Defining rules* (deterministic linting/validators with specific failure
     explanations; e.g. generate TypeScript + lint rather than JS).
  2. *Visual feedback* (Playwright MCP screenshots for UI/HTML layout).
  3. *LLM as a judge* ("generally not a very robust method, and can have heavy
     latency tradeoffs", reserved for fuzzy criteria like tone).
- **Read with care:** Pre-Claude-5 (Sept 2025) in-house product guide with a
  worked email-agent example and no quantitative benchmarks. Its opinionated
  SDK-runtime stance sits directly beside our `docs/dependency-layers.md`
  tradeoff (owning a thin custom loop for trace clarity and control vs.
  adopting SDK loop primitives).

### Warp: Open Factory Spec

[`warpdotdev/open-factory-spec`](https://github.com/warpdotdev/open-factory-spec)
· Warp, `v0.1`, commit `a2e08ab586c0c962b19a74cec89781c8bd6f88fa` (read 2026-12-10)
· outside · **described** and **argued** (normative specification + 9 JSON
Schema 2020-12 files; no reference runtime or empirical measurements in repo;
full code/schema walkthrough in
[notes/open-factory-spec-harness.md](../notes/open-factory-spec-harness.md))

- **Core thesis (Harnesses vs. Software Factories):** Treats the inner coding
  harness (`oz`, `claude-code`, `codex`, `gemini`, `pi`) as a pluggable worker
  parameter and standardizes the *outer software factory* in Git (`factory.yaml`,
  `workers/`, `skills/`, `automations/`, `runners/`, `webhooks/`, `scorers/`,
  `benchmarks/`). Core schemas enforce `additionalProperties: false` with open
  `^x-` vendor extensions (`x-warp`).
- **Blueprints & execution semantics:** Optional `blueprint` graphs in
  `factory.yaml` route work across stages using ordered natural-language `when:`
  transitions and human `gates`, running same-worker stages **inline** in one
  session and different-worker stages as **child runs** with `inputs`/`outputs`
  (requiring acyclic worker containment and forbidding `spawnableBy` when a
  blueprint is present).
- **Security & inheritance defaults:** Two independent inheritance chains
  (`workerDefaults → worker → automation` vs. `scorerDefaults → scorer`, so
  judge models never inherit worker models). `secrets` and `mcpServers`
  **replace** rather than merge at lower levels (`[]`/`{}` clears inherited
  grants), secret values never appear in files, and `networkPolicy: {}` denies
  all non-platform egress.
- **Measurement primitives:** `scorers` are strictly LLM-as-a-judge Markdown
  rubrics with `labels`, `passingScore`, and `samplingRate`; `benchmarks` pin
  `startingRepoRefs` to 40-char Git SHAs and vary `configurations` across
  models/harnesses.
- **Read with care:** `v0.1` is a specification-only repo with no reference
  validator or runtime; natural-language transitions, human gates, and
  LLM-judge-only scorers contrast sharply with our findings that code-first
  `RuleSpec` / `check()` hooks (`06f`, `q-011`) and pre-registered `n = 5–10`
  statistical bars (`07e`, Ground Rule 8) catch failure modes prose alone misses.

## Automated harness & prompt optimizers (counterweight to manual guides)

These three sources argue against our default premise (hand-crafted guides, Decision Cards, and explicit human-reviewed harness changes) by searching over prompts or agent code automatically.

### ADAS: "Automated Design of Agentic Systems"

[Automated Design of Agentic Systems](https://arxiv.org/abs/2408.08435)
· Shengran Hu, Cong Lu, Jeff Clune (UBC / Vector Institute), `arXiv:2408.08435`, read 2026-12-09 · outside · **measured**

- **Claim:** Hand-designed agent workflows (Chain-of-Thought, Self-Reflection, debate, role-play) are a temporary phase; a meta-agent (*Meta Agent Search*) that writes candidate agent programs in Python, evaluates them on a validation set, and iterates over a growing archive of prior discoveries outperforms hand-crafted baselines and transfers across domains and models.
- **Tradeoffs vs. Harness Lab's approach:** ADAS searches a much wider structural space than manual templates, but its discovered control flows are harder to audit, lack explicit `revisit when` validity envelopes, and assume a cheap scalar benchmark score.
- **Read with care:** Evaluated on 2024-era reasoning/QA benchmarks (ARC, DROP, MGSM, MMLU, GPQA) rather than stateful tool-calling harnesses with side effects, prompt-cache economics, or untrusted input.

### Darwin Gödel Machine (DGM): Open-Ended Evolution of Self-Improving Agents

[Darwin Gödel Machine: Open-Ended Evolution of Self-Improving Agents](https://sakana.ai/dgm/)
· Jenny Zhang, Shengran Hu, Cong Lu, Robert Lange, Jeff Clune (Sakana AI / UBC / Vector Institute), read 2026-12-09 · outside · **measured**

- **Claim:** Replacing the Gödel Machine's unachievable mathematical proof requirement with empirical benchmark evaluation over an open-ended archive of self-modifying coding agents lifted SWE-bench Verified from `20.0%` to `50.0%` and Polyglot from `14.2%` to `30.7%`, autonomously discovering better editing tools, patch validation, and multi-solution ranking.
- **Tradeoffs vs. Harness Lab's approach:** Directly challenges our "no live self-modification" and "human-gated guide changes" posture. DGM shines when a verifiable sandboxed benchmark exists and compute budgets are large; it struggles when real-world side effects, privacy boundaries, or reward hacking (mutating tests or overfitting to the eval split) make empirical score alone insufficient.
- **Read with care:** High search compute per generation; benchmark-specific gains do not automatically prove generalization without strict held-out discipline (compare [OpenRSI](#alexwortega-openrsi), whose self-rewrites failed to beat a tuned baseline on ALE-Bench).

### GEPA: Reflective Prompt Evolution

[GEPA: Reflective Prompt Evolution Can Outperform Reinforcement Learning](https://arxiv.org/abs/2507.19457)
· UC Berkeley / Stanford, `arXiv:2507.19457`, read 2026-12-09 · outside · **measured**

- **Claim:** Instead of collapsing full agent trajectories into a sparse scalar reward (as in GRPO/RL), GEPA feeds execution traces and error logs to a reflective LLM that diagnoses failures in natural language, mutates prompts/tool descriptions/workflow text, and maintains a **Pareto frontier** of candidates excelling on different subsets—outperforming GRPO and MIPROv2 with up to `35×` fewer rollouts (`~20–100` evaluation examples).
- **Tradeoffs vs. Harness Lab's approach:** Closest to our `customer-ops` reviewer + `07d` error analysis, and cheap enough (`20–100` evals) to run inside our `$10` queue budget! Its tradeoff vs. Decision Cards + code hooks: reflective prompt evolution optimizes prose rapidly on fixed evals, whereas our runs (`q-004`, `q-011`, `q-017`) found that hard code hooks (`sole-call stopWhen`, end-of-run `check()`, deterministic prefetch) often beat prose tuning—making **GEPA vs. a guide's code-hook pick on one decision** a concrete future lab question.

## Code to read

Primary sources rather than descriptions, in TypeScript where possible.

| repo | language | why read it |
|---|---|---|
| [pi](https://github.com/earendil-works/pi) (moved from `badlogic/pi-mono`) | TypeScript, MIT | Minimal 4-tool CLI default (`read`, `bash`, `edit`, `write`, no built-in gates) atop a 12-package harness platform: diff-based `SystemMessage.sections`, cross-provider `transformMessages()` + `strict-tool-limits.ts`, deferred MCP via `codemode` (plus classifier/image models), virtual model routers, economic `CacheWarmer`, tree-structured JSONL compaction, `faux` fake provider, `vitest-evals`, and `pi-durable`. Read at `b64d80094`: see [notes/pi-harness.md](../notes/pi-harness.md). |
| [pi-review](https://github.com/earendil-works/pi-review) | TypeScript, MIT | Single-file `pi` review extension: fresh-context review via session-tree root branching, human-gated `/end-review` summary/fix handoff, ~113-line on-demand rubric with non-blocking human callouts, and zero custom tools/hooks. Read at `f1de050`: see [its entry](#earendil-works-pi-review) and [notes](../notes/pi-review-harness.md). |
| [pi-review-loop](https://github.com/earendil-works/pi-review-loop) | TypeScript, MIT | Zero-LLM `pi` sidecar (`glimpseui` + Monaco) for checkpointed incremental diff review: session-branch `HEAD` + gzip+base64 dirty overrides (0 model tokens), tool-agnostic `chokidar` + `git` watching, and staged `path:line` feedback. Read at `3822e12`: see [its entry](#earendil-works-pi-review-loop) and [notes](../notes/pi-review-loop-harness.md). |
| [opencode](https://github.com/anomalyco/opencode) (moved from `sst/opencode`) | TypeScript, MIT | Permission rules in three kinds of layer (last match wins, a deny nothing undoes, approvals that only settle an ask), and every subcommand of a shell command checked. Argument repair, per-provider cache breakpoints and cache warming, a cache-aware compactor, code mode, background subagents, and a fake model plus an HTTP recorder for tests. Read at `1a5b380`: see [its entry](#opencode). The core is in `packages/core/src`. |
| [Gemini CLI](https://github.com/google-gemini/gemini-cli) | TypeScript, Apache-2.0 | Numeric tier-banded TOML policy engine (`tier + priority/1000`, `default 1 < extension 2 < workspace 3 < user 4 < admin 5`, first match wins, `re2js`), hard default-deny Plan Mode with static tool removal & `"ONLY FOR PLANS:"` description rewriting (cache-busting on mode switch), 4 static `GEMINI.md` scopes + Tier-3 JIT tool-output context, `web-tree-sitter` shell AST + OS sandboxes, 50k/30k backward-FIFO masking + 2-pass `<state_snapshot>` compression, 3-tier loop detection, and `FakeContentGenerator` + tiered evals. Read at `60f8082` on 2026-11-30: see [its entry](#google-gemini-cli) and [notes](../notes/gemini-cli-harness.md). |
| [mini-swe-agent](https://github.com/SWE-agent/mini-swe-agent) | Python, MIT | Minimal 190-LOC agent (`~68`-LOC loop) with one stateless `bash` tool across 7 backends (`bwrap` omits `--unshare-net`), linear append-only history, `InterruptAgentFlow` exception control flow, v2 native tool calling (`Model`-owned wire protocol), Jinja 5k+5k middle truncation, `finish_reason`-aware format errors, 3 deterministic fake models, and 460 tests. Read at `04d809c` on 2026-11-30: see [its entry](#mini-swe-agent) and [notes](../notes/mini-swe-agent-harness.md). |
| [Evalatro](https://github.com/alesha-pro/evalatro) | TypeScript, ISC | Stateless 2-message Balatro benchmark with carried `notes` scratchpad (1,200-char cap unenforced at runtime; omission falls back to raw reasoning), single-source Zod registry + golden schema test (`test/tool-schemas.golden.json`), fog-of-war card masking, 12 index-based tools sent every turn, sentinel illegal-move scoring + server rescoring, and reactive HTTP 400 field stripping. Read at `89c07d4` on 2026-11-30: see [its entry](#alexey-fateev-evalatro) and [notes](../notes/evalatro-harness.md). |
| [balatrobot](https://github.com/coder/balatrobot) and [BalatroLLM](https://github.com/coder/balatrollm) | Lua and Python | In-process LÖVE JSON-RPC 2.0 HTTP server (4-tier validation, `on_game_over` pause hook, `.jkr` save fixtures, exposes face-down cards with `state.hidden=true`) + fresh-turn Python player (last-10 actions memory, deterministic `ROUND_EVAL`/`BLIND_SELECT`, per-state `get_tools()` swapping vs. `cache_control`, full-stack persona folders, and verified glue bugs missed without fake-model `Bot` tests). Read at `e7c6db8` and `6269c59` on 2026-11-30: see [its entry](#coder-balatrobot-balatrollm-and-balatrobench) and [notes](../notes/balatrobot-balatrollm-harness.md). |
| [ponytail](https://github.com/DietrichGebert/ponytail) | Markdown, JS hooks & Python benchmark | ~40-line soft-guardrail ruleset ("smallest complete change" ladder + "Never cut" floor + closing "what I skipped" disclosure), `SessionStart` ≤2k-char regex codebase map + `SubagentStart` propagation hooks, and 585-session isolated headless Claude Code benchmark (`--selftest`-gated judges, blind Reader→Grader reply judge; claimed mutation script absent from `ebd8654`). Read at `ebd8654` on 2026-11-30: see [its entry](#dietrich-gebert-ponytail) and [notes](../notes/ponytail-harness.md). |
| [omp-statecompact](https://github.com/alesha-pro/omp-statecompact) | TypeScript (Bun), MIT | Keyed 8-section `set`/`delete` compaction plugin (1,787 LOC `src/`, 69 offline tests): 5 deterministic reconcilers (last-run-wins per test-runner stream, explicit closures), 5 `assertPatchSafe` guards (user/tool-result-only deletion evidence, mass-deletion collapse, cross-section primitive conflicts, superseded-value-in-goal), double-pass regex redaction + thinking-block stripping, 1 repair retry + native OMP fallback (`benchmark/` gitignored). Read at `26ea2c8` on 2026-11-30: see [its entry](#alexey-fateev-statecompact) and [notes](../notes/omp-statecompact-harness.md). |
| [Vercel's harness course](https://vercel.com/academy/build-ai-agent-harness) | TypeScript (AI SDK v7), 38-lesson course | Read all 38 public lessons on 2026-11-30 (`described`/`argued`): builds `TeensyCode` with 7 tools (`read`, `grep`, `bash`, `task`, `askUser`, `todo`, `loadSkill`—`write`/`edit` unimplemented), 5-section doubled-negative descriptions against "bash gravity", `SAFE_PREFIXES` `startsWith` gating (misses 4/10 of `06a`'s write cases) + `ApprovalConfig`, 3-backend `Sandbox` (`local`, `just-bash` CoW, conceptual cloud), per-step `pruneMessages` + `[0]`/`[last]` cache breakpoints, Haiku Explorer / Sonnet Executor subagents, and conceptual cloud lifecycle patterns. See [its entry](#vercel-academy-build-your-own-ai-coding-agent-harness) and [notes](../notes/vercel-harness-course.md). |
| [gondolin](https://github.com/earendil-works/gondolin) | Rust, TypeScript & Zig, MIT | Local Linux micro-VM (`libkrun`, QEMU, Firecracker / AWS Nitro Sandboxes) with userspace `smoltcp` TCP/IP, HTTP/TLS MITM + host-side secret placeholder substitution, 3-tier HTTP policy engine (declarative Rust → embedded `djs` snapshots → Node hooks), programmable VFS (`openat2(RESOLVE_BENEATH)`, `ShadowProvider`, `ObjectProvider`), and qcow2 disk checkpoints. Read at `b941ae92d` on 2026-11-30: see [notes/gondolin-harness.md](../notes/gondolin-harness.md). |
| [psh](https://github.com/earendil-works/psh) | Rust & Wasm, MIT | Clean-room GNU bash 5.3 interpreter + 49 in-process utilities (`rg`, `fd`, `awk`, `sed`, `jq`) with a sans-IO stepped engine and an AST command classifier (`psh-classify`: catches 10/10 of 06a's write cases and classifies 52.1% of 295k agent commands as `read_only`, scoped by Decision `D036` to reporting/replay rather than hard sandboxing; note an attached `sed -e'w out'` edge case). Read at `234d9a999` on 2026-11-30: see [notes/psh-harness.md](../notes/psh-harness.md). |
| [djs](https://github.com/earendil-works/djs) | `no_std` Rust & Wasm, MIT | Single-arena `u32`-offset JS/TS VM (419 KB brotli wasm, 39,325/39,365 test262) replacing QuickJS in `pi` codemode and embedded in `gondolin-hooks-djs`: 0.08 ms startup, zero-copy outbound reads, fuel + uncatchable `djs_interrupt` polling, and idle-point logical heap snapshots with dual bytecode hashes that survive engine upgrades (with `deliveries` replay fallback). Trades a 419 KB wasm module for hard memory/ReDoS bounds compared to host-process JS interpreters like `psychoscript`. Read at `21eda41a0` on 2026-11-30: see [notes/djs-harness.md](../notes/djs-harness.md). |
| [poteto/noodle](https://github.com/poteto/noodle) | Go | Hybrid LLM scheduler (`schedule:` frontmatter, `mise.json` → `orders-next.json`) + deterministic Go stage advancement (`execute → quality → reflect`), bypassed CLI approvals inside linked worktrees + serialized merge queue + `supervised` `pendingReview` gate, PID crash adoption, bare-wikilink `brain/` + `reflect`/`meditate` loop, and verified doc-vs-code gaps (`manual` `CanSchedule`/`CanDispatch` & `ValidateEpoch` unwired in `loop/`, parallel `group`s schema-only, `Stuck` hardcoded `false`, dirty-worktree rebase-abort bug). Read at `82d2921` on 2026-11-30: see [its entry](#poteto-noodle) and [notes](../notes/noodle-harness.md). |
| [poteto/verification-skill-example](https://github.com/poteto/verification-skill-example) | Markdown / skills | Scoped 33-file Markdown behavior map (uniform 4-H2 contract + `multi-surface-journeys.md`), `control-atlas.mjs` CDP interface (script omitted), `--checkout` worktree refusal, `doctor` freshness gate, anti-proxy proof bar (`eval` read-after-act only + mock boundary), and structured skip reporting; zero automated map validation (`*.preview.tsx` vs. `*.canvas.tsx` drift present). Read at `d5abe70` on 2026-11-30: see [its entry](#poteto-verification-skill-example) and [notes](../notes/verification-skill-example-harness.md). |
| [poteto/brainmaxxing](https://github.com/poteto/brainmaxxing) | Markdown, shell hooks & Python | Obsidian `brain/` vault + `SessionStart`/`PostToolUse` hooks + 16 principles + 6 skills (`/reflect`, `/ruminate`, `/meditate`, `/plan`, `/review`, `/brain`); aggressive LLM-audited pruning across `brain/`, `CLAUDE.md`, and `MEMORY.md` contrasting with `claude-memory-bridge`; verified script/hook bugs (`PostToolUse` `"brain/"` matcher, `auto-index-brain.sh` dropping `plans/index` & double-emitting `principles`, `extract-conversations.py` dropping tool blocks & `<=10`-char corrections). Read at `ec4d8e4` on 2026-11-30: see [its entry](#poteto-brainmaxxing) and [notes](../notes/brainmaxxing-harness.md). |
| [poteto/how](https://github.com/poteto/how) | Markdown / Cursor skill | Complexity-gated `readonly: true` fan-out (1 direct Opus explainer vs. 2–4 parallel `gpt-5.4` explorers + code-verifying `claude-opus-4.6` synthesizer), explain-first 3-model Critique (`claude-opus-4.6`, `composer-2`, `gpt-5.4`) with pragmatic lead triage (`Act on`/`Consider`/`Noted`/`Dismissed`), and sanctioned way-out (`Open Questions`, valid empty critique); unbounded critique cost, hardcoded model IDs, and anchoring risk. Read at `b1ef429` on 2026-11-30: see [its entry](#poteto-how) and [notes](../notes/how-harness.md). |
| [stablyai/orca](https://github.com/stablyai/orca) | TypeScript & Rust | Worktree-per-agent ADE meta-harness wrapping 20+ coding CLIs with SQLite Run/Task/Dispatch/Mailbox engine (20-commit stale-base guard, 3-failure breaker, strict pane-identity completion, no auto-merge), asymmetric hooks + OSC 7501, 3-party `allow_once`/`personOnly` approvals, and persistent PTY daemon (0/14,500 socket handover gaps). Read at `4821bdf7` on 2026-11-30: see [its entry](#stablyai-orca) and [notes](../notes/orca-harness.md). |
| [NVIDIA/auto-ontology](https://github.com/NVIDIA/auto-ontology) | Python, Apache-2.0 | Zero-schema plain-Python ReAct loop + hard `tables_not_shown` retrieve gate over `pgvector`/`pg_trgm`/`join_path_edge`, one-shot soft-retry `fanout`/`empty_result` guardrails (off by default), curated 9-tool read-only MCP allow-list + `check_answerable`, AST provenance, and edit-preserving incremental compilation (`fallback`-term staleness, inert `_usage_score`). Read at `a00a390` on 2026-11-30: see [its entry](#nvidia-auto-ontology) and [notes](../notes/auto-ontology-harness.md). |
| [cwe6279/arml](https://github.com/cwe6279/arml) | Python, MIT | Plain-text regex-parsed XML-like tool markup + streaming parser, strict runtime-repair vs. training-lint split, `arml.turn/1` outcome-annotated JSONL log (vs. `TraceRecord`), append-only `tools_notice()`, CI-enforced incident-backed prompt rules (`lessons.json`), and llama.cpp Arms 1–2 benchmark (Gemma 4 E4B thinking-off 75/78 vs. 45/78 native; Arm 3 unmeasured). Read at `bedb36a` on 2026-11-30: see [its entry](#cwe6279-arml-21) and [notes](../notes/arml-harness.md). |
| [owl-fleet/labyrinth-bench](https://github.com/owl-fleet/labyrinth-bench) | Python, MIT | Zero-judge deterministic DEGs (`nav-3` retention, `rev-2` mutable currency with value collisions + `C: 3→6→3` recall revisions), pluggable `ContextPolicy` (`W+R+M` vs. `W+R+M+K` commit ledger vs. `W+R+M+P` failure pad), 5-line `--look-gate` interceptor (4.5→21–28, 0 guesses vs. 5.5 / 30/30 guesses for prompt rule), and Ollama `/v1` `num_ctx` trap. Read at `05501b4` on 2026-11-30: see [its entry](#will-deaver-owl-fleet-labyrinthbench) and [notes](../notes/labyrinth-bench-harness.md). |
| [earendil-works/pi-claude-code](https://github.com/earendil-works/pi-claude-code) | TypeScript, MIT | Wraps `claude -p` as a thin transport via an inert MCP tool inventory + loopback HTTP `TurnRelay` (≤1 upstream request/turn, raw SSE capture, canonical user-message rebuild stripping `<system-reminder>` blocks, ≤4 cache breakpoints, `isUsingOverage` guard; cold replay on tool boundaries). Read at `d5b5e04` on 2026-11-30: see [its entry](#earendil-works-pi-claude-code) and [notes](../notes/pi-claude-code-harness.md). |
| [earendil-works/absurd](https://github.com/earendil-works/absurd) | SQL & TS/Py/Go, Apache-2.0 | Postgres-only durable execution in a 3,158-line SQL schema (`t_`/`r_`/`c_`/`e_`/`w_` tables, optional UUIDv7 partitioning, `FOR UPDATE SKIP LOCKED` leases, `AB001`/`AB002` fencing, first-write-wins events, `beginStep`/`completeStep` agent logging; note unauthenticated `POST /api/tasks/retry` in `habitat`). Read at `eb36273` on 2026-11-30: see [its entry](#earendil-works-absurd) and [notes](../notes/absurd-harness.md). |
| [earendil-works/pi-durable-cloudflare](https://github.com/earendil-works/pi-durable-cloudflare) | TypeScript, MIT | Durable Pi harness on Cloudflare Durable Object SQLite with arm-before-admit multiplexed single alarm (60s heartbeat + sleeps), hibernating WebSockets + Chord delta streaming, transactional `requestId`/`ScheduleIntent` idempotency, and crash-idempotent task-owned search subagents with search-turn corpus exclusion. Read at `b68bf92` on 2026-11-30: see [its entry](#earendil-works-pi-durable-cloudflare) and [notes](../notes/pi-durable-cloudflare-harness.md). |
| [dmmulroy/anti-slop](https://github.com/dmmulroy/anti-slop) | TypeScript, MIT | 18 generic + 5 Effect AST/scope-only Oxlint rules with domain-teaching diagnostics, `// SAFETY:` gate, and skill-driven vendoring + 3-way merge (`UPSTREAM.md`); commit `63dbb09` recommends `cloudflare/oxlint-config` over `anti-slop` for most teams. Read at `63dbb09` on 2026-11-30: see [its entry](#dmmulroy-anti-slop) and [notes](../notes/anti-slop-harness.md). |
| [kenn-io/roborev](https://github.com/kenn-io/roborev) | Go | Local daemon + SQLite queue (+ optional Postgres sync) wrapping 13 coding CLIs + ACP for post-commit/CI reviews and worktree `refine` loops: `SchemaVersion=4` structured findings (`verdict` never relaxes a finding) + 3-way `OutputKind` pre-filter, provenance-tracked multi-model panels + short-circuit synthesis, execution-based `nono`/`systemd-run` Codex CI finding verifier (`CODEX_PHANTOM` proxy + live canary self-check), `--help` capability probing + Claude `init` self-audit + `features.hooks=false`, choke-point forge/loader env scrubbing, and AST-enforced test isolation guards. Read at `3582c9ab` on 2026-11-30: see [its entry](#kenn-ioroborev) and [notes](../notes/roborev-harness.md). |
| [boldsoftware/meat](https://github.com/boldsoftware/meat) | Go (0 deps) | Source-anchored diff-abridging harness: model submits coordinate-based `remove`/`replace`/`fold` edit plans compiled mechanically over the immutable diff (auto import removal, symmetric move enforcement, Python structural invariants, machine-computed `ElisionLine`), one-shot soft retention refinement with `fallback`, full rendered-surface `RubricHash` + frozen-prompt-surface policy, structural chunking (400 KB/4 MB), stdlib Anthropic/OpenAI clients (no `cache_control`) + `exe.dev` edge-injected gateway, and candid live evals (87.5–90.9% elided on <25-row demos vs. 29.2% / 471k input tokens / 234s on 3 larger Python commits). Read at `f39f41df` on 2026-11-30: see [its entry](#boldsoftwaremeat) and [notes](../notes/meat-harness.md). |
| [openclaw/openclaw](https://github.com/openclaw/openclaw) | TypeScript | Multi-channel agent gateway that internalized Pi (`@openclaw/agent-core`, `@openclaw/ai`, keeping only `@earendil-works/pi-tui`): 3-region cache-aware system prompt manifest (`stable`/`dynamic`/`runtime`) + 45/35/15 `AGENTS.md` policy-digest truncation, cache-TTL-gated frozen in-memory tool-result projection, pre-compaction delta-only memory flush + calibrated 3-phase cron "Dreaming" (`>= 0.75`), homoglyph/special-token-scrubbed data-only external-content banners + runtime taint attenuation, 8-layer tool policy + two-phase exec approvals, opt-in hardened Docker/Podman sandbox with dynamic `agent → session` escalation, model-scoped transient cooldowns, `spawnedBy` depth-5 subagents, and 11+ command lanes. Read at `198cb20d` on 2026-11-30: see [its entry](#openclawopenclaw) and [notes](../notes/openclaw-harness.md). |
| [langchain-ai/deepagents](https://github.com/langchain-ai/deepagents) | Python, MIT | Batteries-included agent harness SDK + `dcode` CLI: ordered middleware stack, schema-only default prompt + per-model `HarnessProfile` overlays (Opus 4.7, Codex, Nemotron), `20k`-token spill with `5+5` head+tail preview, 3-stage non-destructive compaction + `DeltaChannel`, anchored mid-conversation tool disclosure, cached-prefix `mode="fork"` keeping `task` with call-time refusal, and `FilesystemPermission` (built-in FS tools only). Read at `865eacb` on 2026-11-30: see [its entry](#langchain-deepagents) and [notes](../notes/deepagents-harness.md). |
| [langchain-ai/open-swe](https://github.com/langchain-ai/open-swe) | Python & TypeScript, MIT | Async coding agent (Robin) built on `deepagents` + private `managed-deepagents`: 5-tier prompt-cache layout + parallel `ToolMessage` canonical reordering (`_in_call_order`), QuickJS code mode + `search_tools`, compaction-aware JIT ancestor `AGENTS.md` on `read_file`, zero-secret sandbox proxy callbacks, SHA-pinned `--force-with-lease` push guards, TLA+-verified steering (`SteerRace.tla`), and trace-only behavioral trajectory evals. Read at `8d96298` on 2026-11-30: see [its entry](#langchain-open-swe-robin) and [notes](../notes/open-swe-harness.md). |
| [langchain-ai/langgraph](https://github.com/langchain-ai/langgraph) | Python, MIT | BSP/Pregel durable execution runtime (`1.2.24`): 3-tier `durability` (`sync`/`async`/`exit`), `pending_writes` + `@task` replay memoization, exception-driven `interrupt()` (re-executes node from line 1), beta `DeltaChannel` against O(N^2) message-checkpoint bloat, subgraphs/`Send`/`Command(graph=Command.PARENT)`, and `JsonPlusSerializer` (permissive msgpack by default). Read at `3e3dbd4` on 2026-11-30: see [its entry](#langchain-langgraph) and [notes](../notes/langgraph-harness.md). |
| [langchain-ai/openwiki](https://github.com/langchain-ai/openwiki) | TypeScript, MIT | Codebase wiki CLI/MCP on `deepagents@1.15.1`: deterministic `repo://path#Lx-Ly` Claims sidecars with 7-anchor relocation preflight before no-op skip, anti-preload `AGENTS.md` + ephemeral in-memory FTS5 retrieval, inverted-control lifecycle MCP (`begin -> submit_plan -> next_page -> submit_page -> finish`), 2-command shell confinement in native mode, and non-fatal Mermaid/link finalizers. Read at `c6cac5e` on 2026-11-30: see [its entry](#langchain-openwiki) and [notes](../notes/openwiki-harness.md). |
| [langchain-ai/langmem](https://github.com/langchain-ai/langmem) | Python, MIT | Hot-path full-overwrite memory tools vs. debounced background `ReflectionExecutor`, Trustcall JSON-patch consolidation (`RemoveDoc`, `phases`), 3-tier prompt optimization (`prompt_memory`/`metaprompt`/`gradient` + `get_var_healer` + `MultiPromptOptimizer`), incremental `RunningSummary`, and 11 verified code/doc bugs (`query_limit // 4 == 1`, zero offline unit tests outside `short_term/`). Read at `4beb9c3` on 2026-11-30: see [its entry](#langchain-langmem) and [notes](../notes/langmem-harness.md). |
| [langchain-ai/openevals](https://github.com/langchain-ai/openevals) & [agentevals](https://github.com/langchain-ai/agentevals) | Python & TypeScript, MIT | `openevals` (`v0.2.5`) absorbed `agentevals`'s 4-mode trajectory matchers (`strict`/`unordered`/`subset`/`superset`) with 4 bugfixes and adds `reasoning`-before-`score` strict judge schemas, hybrid exact+LLM JSON matching, role-inverted multi-turn user simulators, and local Pyright/TS vs. E2B code evals; `agentevals` retains LangGraph `StateSnapshot` `graph_trajectory/`. Read at `999e325` and `946ad15` on 2026-11-30: see [their entry](#langchain-openevals-and-agentevals) and [notes](../notes/openevals-agentevals-harness.md). |
| [langchain-ai/deepagentsjs](https://github.com/langchain-ai/deepagentsjs) | TypeScript, MIT | TS port of `deepagents` (~75–80% parity): adds per-call `isAnthropicModel(request.model)` cache gating, adaptive `1.1×` `tokenEstimationMultiplier` on `ContextOverflowError`, `tracePolicy: { processInputs: omitPayload }`, and WASM QuickJS REPL; omits Python's compaction reasoning-strip, memory injection hardening, and post-history fork prompt placement. Read at `9bd1bc4` on 2026-11-30: see [its entry](#langchain-deepagentsjs) and [delta](../notes/deepagents-harness.md#typescript-port-delta-langchain-aideepagentsjs). |
| [langchain-ai/langgraph-bigtool](https://github.com/langchain-ai/langgraph-bigtool) | Python, MIT | Minimal 304-LOC `retrieve_tools` meta-tool + per-turn dynamic `llm.bind_tools([retrieve_tools, *selected])` over `BaseStore` (semantic or `Literal` category retrieval); mutates `tools` mid-conversation (breaking caches and Anthropic thinking blocks). Read at `b996f83` on 2026-11-30: see [its entry](#langchain-langgraph-bigtool). |
| [langchain-ai/langgraph-swarm-py](https://github.com/langchain-ai/langgraph-swarm-py) | Python, MIT | Minimal ~180-LOC sticky `active_agent` router + zero-arg `Command(goto=..., graph=Command.PARENT)` peer handoffs over a shared `messages` list; leaves parallel tool calls unhandled on handoff and has no ping-pong cap beyond `recursion_limit`. Read at `8956b13` on 2026-11-30: see [its entry](#langchain-langgraph-swarm-py). |
| [openai/codex](https://github.com/openai/codex) | Rust (+ TS/Py SDKs), Apache-2.0 | 130+ Rust crate harness: SQ/EQ protocol + `app-server`, turn-scoped Responses WebSocket + `x-codex-turn-state`, freeform Lark-grammar `apply_patch` + 4-pass fuzzy `seek_sequence`, `RwLock` parallel tool scheduling, `bwrap`+`seccomp`/Seatbelt/RestrictedToken + Starlark `execpolicy` + `GuardianSubagent`, speculative background remote compaction, two-phase DB-leased memory pipeline, MultiAgent V2, and 303 offline wiremock/WS suites. Read at `1ba4c7b` on 2026-11-30: see [its entry](#openai-codex) and [notes](../notes/codex-harness.md). |
| [cline/cline](https://github.com/cline/cline) | TypeScript (Bun), Apache-2.0 | Post-rewrite SDK monorepo (`@cline/agents`, `@cline/core`, `@cline/llms`): native JSON tool streaming (XML removed), clean advertised vs. lenient parse Zod unions, model-routed `editor` vs. `apply_patch`, adjacent parallel/sequential batching, compaction-first `max-tokens` recovery + deterministic `basic` overflow fallback, in-repo `refs/cline/checkpoints/*` + persistent `GIT_INDEX_FILE`, `spawn_agent`/`AgentTeamsRuntime`, and VCR cassettes (verified `mergeToolInputText` overwrite hazard & `restrictToCwd` absolute-path bypass). Read at `d92f939` on 2026-11-30: see [its entry](#clinecline) and [notes](../notes/cline-harness.md). |
| [NousResearch/hermes-agent](https://github.com/NousResearch/hermes-agent) | Python (+ TS UI), MIT | Persistent self-improving multi-surface harness (8,967 tests): persist-before-execute SQLite tool rounds, path-overlap parallel batching, frozen `MEMORY.md`/`USER.md` + background-fork review + inactivity `Curator`, adaptive `auto` cache TTL (`5m` machine-paced; `5m→1h` interactive), zero-LLM FTS5 session recall (with `cron` demotion), 10-strategy fuzzy patch + V4A, refunded-budget Python `execute_code` PTC, Guardian approvals, compaction recall eval, and loopback `FakeLLMServer`. Read at `c700d85c` on 2026-11-30: see [its entry](#nousresearch-hermes-agent) and [notes](../notes/hermes-agent-harness.md). |
| [deepseek-ai/deepseek-harness](https://github.com/deepseek-ai/deepseek-harness) | TypeScript (Cordis), MIT | Everything-is-a-plugin event-sourced harness (`v0.2.3-alpha.3`): incremental in-history system prompt & tool deltas, SHA-256 prefix-bound Anthropic thinking signature stripping, TypeScript PTC (`run_code`) + CAS file observation guard, write-only OS sandboxes (`bwrap`→Landlock/Seatbelt/Windows ACL) + authority-tagged LLM `auto-review`, KV-cache-preserving summarization, `fork`/`spawn`/team subagents, runtime Cordis plugin self-modification, and keyless v3/v4 replay tests. Read at `841f76d3` on 2026-11-30: see [its entry](#deepseek-ai-deepseek-harness) and [notes](../notes/deepseek-harness.md). |
| [xai-org/grok-build](https://github.com/xai-org/grok-build) | Rust (107 crates), Apache-2.0 | Single-leader ACP daemon + 3-protocol `SamplerActor` (40,120 test annotations + `PtyHarness`): 5 pluggable tool namespaces (exact `search_replace`, 3-scheme `hashline`, ported `codex`/`opencode`), BM25 MCP `search_tool`/`use_tool`, `nono` Landlock/Seatbelt + seccomp + live hold-and-ask egress proxy, 95%/5% prefire two-pass compaction, dual Legacy/v2 Dream memory, server doom-loop abort/replay, CoW worktrees, and embedded Rhai workflow engine. Read at `2bdd1d6` on 2026-11-30: see [its entry](#xai-org-grok-build) and [notes](../notes/grok-build-harness.md). |
| [Aider-AI/aider](https://github.com/Aider-AI/aider) | Python, Apache-2.0 | Counterweight to tool-calling agent loops: plain-text edit blocks (`diff`/`udiff`/`patch`/`whole`, function calling deprecated), strict-match + `find_similar_lines` reflection (edit-distance fuzzy disabled), two-model `ArchitectCoder`/`editor` split, tree-sitter + personalized PageRank `RepoMap` (`map_refresh="files"` for caching + 295s keepalive pings), `dirty_commit`+`auto_commit`+`/undo`, and hard-blocked shell execution even under `--yes`. Read at `5dc9490` on 2026-11-30: see [its entry](#aider-ai-aider) and [notes](../notes/aider-harness.md). |
| [meta-models/muse-code-sdk](https://github.com/meta-models/muse-code-sdk) | TS/Py/Rust SDKs, MIT | Open MSP v1 protocol & SDKs for Meta's closed `muse` Rust host (`1.4.25`): out-of-process stdio JSON-RPC daemon, client-minted UUIDv7 `commandId` idempotency + SHA-256 dedup, deterministic `SessionFold` + opaque-cursor `GapFiller`, server-authored `ApprovalChoice` + multi-stage `requirementId` race guards, 20 hooks, 58 conformance transcripts, and wire-tap replay attribution (`binary` vs. `facade`). Read at `e6ef4a6` on 2026-11-30: see [its entry](#meta-models-muse-code-sdk) and [notes](../notes/muse-code-sdk-harness.md). |
| [PrimeIntellect-ai/prime-agent](https://github.com/PrimeIntellect-ai/prime-agent) | Rust & Python, MIT | Rust port of `pi` (`v0.10.7`, 11 crates + 2,026-LOC CPython NDJSON kernel): single-tool `python_repl` PTC surface, `dill` v2 namespace snapshots (`_RestoredFileStub`) + `[python-state]` compaction survival + `rlm.session.messages()`, 1s `await bash()` snapshot degradation, Continual Harness `/refine` (5 artifact kinds, `RLM_HARNESS_READ_ONLY=1` child, `baseline_state` CAS, rollback, query-invariant `[harness-digest]`), supervisor/per-session-worker daemon + coalescing `inbox.jsonl`, `pa-factory` FSMs, System 1 `decision` child, and `pa-perf`/`faux` suites (note single-block Anthropic `system` serialization & 8-hex entry ID collisions). Read at `e955fba` on 2026-12-02: see [its entry](#prime-intellect-prime-agent-verifiers-and-drivingbench) and [notes](../notes/prime-agent-harness.md). |
| [PrimeIntellect-ai/verifiers](https://github.com/PrimeIntellect-ai/verifiers) | Python (+ JS hooks), MIT | Orthogonal `verifiers.v1` eval & RL rollout engine wrapping 14 CLI/ACP harnesses (`prime-agent`, `rlm`, `codex`, `claude-code`, `pi`, `hermes-agent`, `deepseek`, etc.) behind a 3-dialect HTTP `InterceptionServer` + `/tool` gate (synthesizing nested Code Mode calls), dual `EvalClient` vs. `TrainClient` (`bridge_to_next_turn` token IDs, `MessageNode` DAG branches, MoE `routed_experts` prefill fixup), `ScoringConfig(mode="isolated")` + `AgenticJudgeEnv` + `RubricJudge` (`structured_output=False`, `Criterion.drop`), provider-tool egress mediation, VM memory snapshots + loopback `Relay`, and dual loopback fake servers. Read at `ba61d7b` on 2026-12-02: see [its entry](#prime-intellect-prime-agent-verifiers-and-drivingbench) and [notes](../notes/verifiers-harness.md). |
| [exoharness/exo](https://github.com/exoharness/exo) | Rust, TypeScript & Wasm, MIT | Exokernel runtime splitting protected Rust `exoharness` (UUIDv7 event batches, 8k→4k artifact spilling, AAD-bound AES-GCM vaults, `exo_egress_` HTTPS substitution + OAuth `401` refresh + `#451` `EgressRequestValidator`, non-erasing `rewind_sandbox`, 10 sandbox backends) from runtime-editable TS/CLI policy (`manage_tool` per-round hot reload + deferred `exo-service-guardian` rebuild); note `PROXIED_SNAPSHOT_UNSUPPORTED` on Firecracker/SmolVM and host-Node TS tool execution. Read at `968c617` on 2026-12-02: see [its entry](#uc-berkeley-skylab-exo-runtime-harness) and [notes](../notes/exo-harness.md). |
| [clavia-labs/tardigrade](https://github.com/clavia-labs/tardigrade) | TypeScript (Effect / Bun / DO), MIT | Moore-machine actor runtime (`tardie` `v0.59.0`, `{ view, effects } = f(event log)`): synchronous `durableAtom`/`effectAtom` projections, `StoredModelContext` + resumable SHA-256 `InputDigest` (linear `O(N)` over 10k events), 500-event chunked checkpoints, `generation`-fenced `Scheduler` (`#881`) + `Watchdog`, usage-anchored compaction + WASM SQLite/FTS5 `log` tools, fail-closed `workspaceIdempotency`, ordinal-checked `codeMode`, and 30 Quint + 45 TLA+ specs with required negative models. Read at `593ca91` on 2026-12-02: see [its entry](#arjun-kumar-hatchery-and-tardigrade) and [notes](../notes/tardigrade-harness.md). |
| [open-jarvis/OpenJarvis](https://github.com/open-jarvis/OpenJarvis) | Python, Rust (PyO3) & TS, Apache-2.0 | 5-primitive local-first `Spec` (`Intelligence`, 13 local `Engine`s incl. native Ollama `num_ctx=16384` + `think=False` + `/no_think` scrubber + Apple `afm`, `Agents` incl. text/native `orchestrator`, `rlm`, and 6 hybrid local+cloud loops, `Tools & Memory` with `frozen_prefix` + `HybridMemory` RRF + `_session_taint`, and offline cloud-teacher `spec_search` + `BenchmarkGate`) + hardware joule counters (`BASIS_SOC` Apple ANE/GPU/CPU/DRAM, NVML, RAPL); note `ENGINE`/`LORA_FINETUNE` applier stubs, multi-edit `before_snap` bug, Rust `LoopGuard` `poll_budget` session cap, and blanket HTTP `400` tool-stripping. Read at `9acb08e` on 2026-12-02: see [its entry](#stanford-hazy-research-openjarvis) and [notes](../notes/openjarvis-harness.md). |
| [yc-software/qm](https://github.com/yc-software/qm) | TypeScript & Postgres SQL, MIT | Y Combinator's multi-surface Quartermaster atop vendored `pi-coding-agent` (`165` Postgres tables, `1,269` per-file template-DB test suites): single `items` WAL + `FOR UPDATE SKIP LOCKED` `runs` leases + blue-green `handBack`, 11 sandbox backends with per-command `__QM_LOAD__` `/proc` pressure trailers, voluntary `runtime` model swaps + `attemptRefusalFallback`, `goal` `GrindBudget` floors + fresh-context `governGoal` (`step_back → pause`), multiplayer `isolated`/`open` scopes + `scratch`/`jobOnly` credential computers + host-executed approvals + `tree-sitter-bash`, lazy `persona:<id>` skills (`#4231`), `cron.script` `exit 0` pre-checks, Arga Slack digital twins, and 21-lens `Wall of shame` PR gate (note silent `500`-char approval truncation & empty default `command-policy`). Read at `23ec1f6` on 2026-12-03: see [its entry](#y-combinator-qm-quartermaster-and-yc-paper-club) and [notes](../notes/qm-harness.md). |
| [zai-org/ZCode](https://github.com/zai-org/ZCode) | TypeScript, Apache-2.0 | Z.ai's coding-agent CLI/runtime (`apps/zcode-cli`, v`4.2.0`, 358 `core` + 40 `dynamic-workflow` test files): compile-time statically analyzed multi-agent workflow DSL (`analyzeWorkflowScript` + closed-set `world.run`/model/artifact approval + 4 static graphs + app-free NDJSON child harness with live `setMaxConcurrency`/`fillHole`), two-tier compaction (`microcompact` 60m idle/pressure trigger + 1M-window `8%` output-reserve scaling + `ToolSearch` hydration across compact), digest-pinned fail-closed workspace hook trust (`stale_digest`), fail-closed Windows `cmd.exe` read-only classifier, `dream` memory consolidation, and 2,739-line `architecture-policy.yaml` with `architecture:context` agent reading packs. Read at `82a618d` on 2026-12-07: see [its entry](#zai-zcode) and [notes](../notes/zcode-harness.md). |
| [stanford-iris-lab/meta-harness](https://github.com/stanford-iris-lab/meta-harness) (+ [tbench2-artifact](https://github.com/stanford-iris-lab/meta-harness-tbench2-artifact)) | Python, MIT (artifact: no `LICENSE`) | Outer-loop harness optimizer (`arXiv:2603.28052`, 52 unit tests): filesystem of prior candidates' code, scores, and raw traces (~10M tokens/iter via Claude Code Opus 4.6 proposer), `pending_eval.json` + `--test` `finalized.json` lock, Harbor TB2 smoke-test/trial-dir scoring, and `experimental/harbor_meta_harness/controller.py` AST + subprocess staging boundary; diffing `tbench2-artifact` (`76.4%`) against `baseline_kira.py` (`74.7%`) shows a single additive `_gather_env_snapshot` probe (note omitted math/text-clf/Haiku artifacts and `~$500`/iter TB2 cost). Read at `4302350` & `57fefdb` on 2026-12-07: see [its entry](#stanford-iris-lab-meta-harness) and [notes](../notes/meta-harness.md). |

## Leads, not read yet

- **[awesome-agent-harness](https://github.com/RUCAIBox/awesome-agent-harness)**:
  a survey bibliography with 502 references (from Marmelab's list; all 13
  primary blog posts and arXiv papers from Böckeler's, Marmelab's, and
  Breunig's leads are now read first-hand above).
- **From alesha-pro's repos (2026-11-28), not read past the README:**
  - [machine-code-llm-battle](https://github.com/alesha-pro/machine-code-llm-battle):
    Opus 5.5 in Claude Code and Gemini 4 Neon in Antigravity each wrote an
    inference engine in hand-typed machine code, checked token for token
    against a reference. Both passed 16 of 16. Opus took 175 turns and
    $21.40, Gemini 90 turns and $16.72. It's one run each, and the model and
    the harness change together, so it can't settle the harness-or-model
    row. It does show what an exact oracle buys: both ran unattended for 90
    to 175 turns.
  - [agents-best-practices](https://github.com/DenisSergeevitch/agents-best-practices)
    (Denis Sergeevitch): a provider-neutral skill on harness design, quoted
    under [StateCompact](#alexey-fateev-statecompact). Only its compaction
    reference was read. Its eight rules restate threads 2 and 4 ("Repeated
    failures become harness features") and cite no evidence.
- **Other [`earendil-works`](https://github.com/orgs/earendil-works/repositories) harness repos & references (surveyed 2026-11-30; overview in [notes/pi-harness.md](../notes/pi-harness.md)):**
  - **[`dquickts`](https://github.com/earendil-works/dquickts)**: QuickJS companion to [`djs`](../notes/djs-harness.md) (not read yet; `gondolin`, `psh`, `djs`, `pi-review`, `pi-review-loop`, `absurd`, `pi-durable-cloudflare`, and `pi-claude-code` are now read first-hand in `## Automated harness & prompt optimizers (counterweight to manual guides)

These three sources argue against our default premise (hand-crafted guides, Decision Cards, and explicit human-reviewed harness changes) by searching over prompts or agent code automatically.

### ADAS: "Automated Design of Agentic Systems"

[Automated Design of Agentic Systems](https://arxiv.org/abs/2408.08435)
· Shengran Hu, Cong Lu, Jeff Clune (UBC / Vector Institute), `arXiv:2408.08435`, read 2026-12-09 · outside · **measured**

- **Claim:** Hand-designed agent workflows (Chain-of-Thought, Self-Reflection, debate, role-play) are a temporary phase; a meta-agent (*Meta Agent Search*) that writes candidate agent programs in Python, evaluates them on a validation set, and iterates over a growing archive of prior discoveries outperforms hand-crafted baselines and transfers across domains and models.
- **Tradeoffs vs. Harness Lab's approach:** ADAS searches a much wider structural space than manual templates, but its discovered control flows are harder to audit, lack explicit `revisit when` validity envelopes, and assume a cheap scalar benchmark score.
- **Read with care:** Evaluated on 2024-era reasoning/QA benchmarks (ARC, DROP, MGSM, MMLU, GPQA) rather than stateful tool-calling harnesses with side effects, prompt-cache economics, or untrusted input.

### Darwin Gödel Machine (DGM): Open-Ended Evolution of Self-Improving Agents

[Darwin Gödel Machine: Open-Ended Evolution of Self-Improving Agents](https://sakana.ai/dgm/)
· Jenny Zhang, Shengran Hu, Cong Lu, Robert Lange, Jeff Clune (Sakana AI / UBC / Vector Institute), read 2026-12-09 · outside · **measured**

- **Claim:** Replacing the Gödel Machine's unachievable mathematical proof requirement with empirical benchmark evaluation over an open-ended archive of self-modifying coding agents lifted SWE-bench Verified from `20.0%` to `50.0%` and Polyglot from `14.2%` to `30.7%`, autonomously discovering better editing tools, patch validation, and multi-solution ranking.
- **Tradeoffs vs. Harness Lab's approach:** Directly challenges our "no live self-modification" and "human-gated guide changes" posture. DGM shines when a verifiable sandboxed benchmark exists and compute budgets are large; it struggles when real-world side effects, privacy boundaries, or reward hacking (mutating tests or overfitting to the eval split) make empirical score alone insufficient.
- **Read with care:** High search compute per generation; benchmark-specific gains do not automatically prove generalization without strict held-out discipline (compare [OpenRSI](#alexwortega-openrsi), whose self-rewrites failed to beat a tuned baseline on ALE-Bench).

### GEPA: Reflective Prompt Evolution

[GEPA: Reflective Prompt Evolution Can Outperform Reinforcement Learning](https://arxiv.org/abs/2507.19457)
· UC Berkeley / Stanford, `arXiv:2507.19457`, read 2026-12-09 · outside · **measured**

- **Claim:** Instead of collapsing full agent trajectories into a sparse scalar reward (as in GRPO/RL), GEPA feeds execution traces and error logs to a reflective LLM that diagnoses failures in natural language, mutates prompts/tool descriptions/workflow text, and maintains a **Pareto frontier** of candidates excelling on different subsets—outperforming GRPO and MIPROv2 with up to `35×` fewer rollouts (`~20–100` evaluation examples).
- **Tradeoffs vs. Harness Lab's approach:** Closest to our `customer-ops` reviewer + `07d` error analysis, and cheap enough (`20–100` evals) to run inside our `$10` queue budget! Its tradeoff vs. Decision Cards + code hooks: reflective prompt evolution optimizes prose rapidly on fixed evals, whereas our runs (`q-004`, `q-011`, `q-017`) found that hard code hooks (`sole-call stopWhen`, end-of-run `check()`, deterministic prefetch) often beat prose tuning—making **GEPA vs. a guide's code-hook pick on one decision** a concrete future lab question.

## Code to read`).
  - **External references from `pi`:** [`badlogic/pi-share-hf`](https://github.com/badlogic/pi-share-hf) + [`badlogicgames/pi-mono`](https://huggingface.co/datasets/badlogicgames/pi-mono) (public coding-agent session dataset, `07`), [`vitest-evals`](https://www.npmjs.com/package/vitest-evals) (`07`), and Docker Sandboxes ([`docker/sbx-kits-contrib`](https://github.com/docker/sbx-kits-contrib/tree/main/pi)) / [NVIDIA OpenShell](https://docs.nvidia.com/openshell/about/overview) (`06e`, `06g`). ([`OpenClaw/OpenClaw`](#openclawopenclaw) is now read first-hand above.)
- **From [`poteto`](https://github.com/poteto)'s repos & stars (surveyed 2026-11-30, not read past descriptions):**
  - **[`poteto/plugins`](https://github.com/poteto/plugins)** (TS fork of Cursor plugins) & **`pstack`** (referenced in [her talk](#lauren-tan-poteto-all-code-is-slop-except-mine) for its statechart and verification skills).
  - **[`cloudflare/oxlint-config`](https://github.com/cloudflare/oxlint-config)** (TypeScript): recommended successor to [`dmmulroy/anti-slop`](#dmmulroy-anti-slop) maintained by Cloudflare and the Vite team (`06b`).
  - **[`anaisbetts/mcp-computer-use`](https://github.com/anaisbetts/mcp-computer-use)** (Rust): MCP server implementing OpenAI CUA for desktop runtime verification.
- **From [Philip Zeyliger's "Revisiting Joel's Test"](#philip-zeyliger-exedev-revisiting-joels-test) & its linked posts (2026-11-30):** All 8 primary links plus [`boldsoftware/meat`](#boldsoftwaremeat) are now read first-hand above (Willison's `cognitive-debt` link post and `customizing-shelley` were checked and skipped as redundant with the primary entries).
- **Google Antigravity CLI (`agy`):** observed first-hand while running inside it (2026-11-29). Relevant to `01d`, `04b`, `04d`, `05b`, `06a`, `06e`, `06f`, `07`, and `09`, plus patterns not yet in the lab map: two-tier `run_command` sandboxing (`.git/` mounted read-only inside a writable workspace, paired with an `after`-hook that tells the model to retry with `BypassSandbox: true` and a prompt rule that shapes shell syntax for the `before`-hook's `binary + subcommand` prefix matcher); middle-truncation of large tool outputs with full spill-to-disk; append-only settings/clock updates inside user turns (`<USER_SETTINGS_CHANGE>`) to preserve the cached system prefix; 3-tier progressive skill loading; dual compact/full JSONL transcripts; reactive inbox wakeups instead of polling; orchestration-as-code (`run_workflow`); and patterns outside the lab map, including mid-transcript model hot-swapping, bilateral doc-to-code lint contracts (`LINT.IfChange`/`ThenChange`), structured pre-execution disambiguation (`ask_question`), zero-turn piggybacked progress telemetry (`update_steps`), conditional watchdog timers with jittered cron (`schedule`), and user-only slash commands (`/compact`, `/learn`) that the agent can recommend but not invoke. Full write-up in [notes/antigravity-harness.md](../notes/antigravity-harness.md).
