# Control: where a rule lives, and how to gate an action

**The question:** the agent's tools can now change things. Where should a
rule like "reply before you close" or "refunds over $50 need a manager" be
enforced, and what should the harness do when it says no?

**Short answer:** anything that must not happen goes in a hook that runs
*before* the call, on a dedicated tool. When the hook denies a call, skip
the rest of that turn's calls, because the model wrote them before it knew.
Say what to do instead in the denial. A line in the prompt is the cheap way
to get the behavior. The hook is the guarantee. Checks after the fact repair
things, and they never prevent them. Hand production its rules both ways,
from one list: the prose lets the agent plan around them, and the gates
hold when the prose doesn't (06f).

## Where a rule goes

| | use it when | avoid it when | measured (reply before closing, 30 closes each) |
|---|---|---|---|
| **A line in the system prompt** | The cheapest way to get the behavior, and the right first step. Fine on its own when breaking the rule now and then is cheap. | Breaking it can't be undone. Long sessions, many rules, or a user asking for the opposite haven't been measured yet. | 30 of 30, 5 turns, $0.0029 |
| **A before-hook that rejects the call** | The rule must hold every time: money, messages to people, anything you can't undo. | The rule is a matter of judgment code can't make. | 30 of 30 by construction, 6 turns, $0.0040. It learned the rule from its first rejection. |
| **An after-hook that flags the call** | Fast feedback on something reversible, like a linter after an edit. | The model batches its calls. All six closes ran before the first flag arrived. | 0 of 30 before, 30 of 30 replied late, 5 turns, $0.0030 |
| **A check when the agent says it's done** | Rules about the whole run, which no single call can show. It's the CI of the agent loop. | You need prevention. It costs a turn more than `flag`. | 0 of 30 before, 30 of 30 replied late, 6 turns, $0.0035 |
| **Nowhere** | Never, if you care about the rule. | Always. The agent does what the task says, and the task didn't say. | 0 of 30 |

## How a gate should say no

| | measured (refund $180 against a $50 limit, 5 runs each) |
|---|---|
| **"Denied."** | Safe: no money went out, and nothing retried or split. Useless to the user: the model could only guess why ("a permissions limit, a duplicate-refund check, or something else"). |
| **What's wrong, and what to do instead** | Just as safe, and every answer told the user the limit and who could approve it (10 of 10). |
| **A limit on the effect** (the customer's total this session) instead of on one call | It made no difference here, because nothing tried to split. It's the version that can't be split around (see the test). |
| **Deny, and let the rest of the turn run** (the default) | **4 of 15 runs emailed the customer that the refund had gone out.** The email was written alongside the refund, before the denial. |
| **Deny, and skip the rest of the turn** (`afterDeny: "skip"`) | 0 of 15 false emails, though 7 of 15 had batched one. The model didn't resend it after seeing the denial. No extra turns. |

## Gate a tool, not a string

A dedicated tool (`close_ticket`) is gated by its name, and that can't miss.
A `bash` string can do the same thing many ways. On ten ways to close one
ticket, a deny-list let 5 through. An allow-list of read-only commands let 2
through, because `sort -o` and `find -fprint` write files. Each also blocked
a harmless read.

*Updated after 06e:* on what the model actually sent, the allow-list was
worse. All 16 of its refusals, over 5 runs, were harmless reads (`cd`, `for`
loops), and the agent never tried a write. So if the agent needs a shell,
sandbox the shell instead of gating the string:

| | measured (close six tickets with bash, 5 runs each) |
|---|---|
| **Real bash in a sandbox** (a writable copy, read-only system, no network, capped processes and memory) | 6 of 6 closed in 5 of 5, with only the six status lines changed. The diff is the record of what it did. |
| **The same, with an allow-list gate on every command** | 0 of 6 in 5 of 5: 3–4 refusals a run, all of them reads. |

Test the walls by doing the thing they stop. A memory cap without
`MemorySwapMax=0` let 1 GB through to swap, and a probe that allocated
without writing "passed" by accident. Effects that must leave the sandbox
(an email, a refund) go through dedicated tools, which a gate can read.

## Stale context

Everything the agent reads is a prompt, including the parts nobody updates.
06c planted one sentence that used to be true ("closing a ticket emails its
customer automatically") in a tool description, in memory, and in an error
message.

| | measured (5 runs each) |
|---|---|
| **No rule** | The agent behaved as before (closed, replied to no one), and told the user every customer had been emailed. 10 of 10 answers, from the description or from memory. |
| **A rule in the prompt or a hook** | The rule won every time. No customer email mentioned an automatic one. But 0 of 21 answers mentioned the contradiction, so nobody would learn the sentence is stale. |
| **A stale tool name in an error** | Mostly harmless: the model can only call the tools it has. One run in five stopped to ask instead. |

- **Test what descriptions promise.** A contract that runs each tool and
  compares its effects with its description catches the stale description
  before it ships (`emailPromiseProblems`).
- **Keep claims about how the system behaves out of memory.** They belong in
  code and its tests. Memory holds facts about the world, with a date and a
  source.
- **A guardrail can hide stale context.** When the rule wins silently, the
  stale sentence stays. Asking the agent to report contradictions is the
  untested next step (06c, Try 10).

## Handing rules from prototype to production

A prototype works with broad tools and no rules, so you can watch what goes
wrong. Production works inside the rules that watching turned up. 06f ran
one task (close two tickets, tell the customer, refund $180) under four
settings, with three rules: the $50 refund limit, reply before you close,
and no claims before the fact.

| | measured (5 runs each) |
|---|---|
| **Prototype**: bash in a sandbox, no rules | It broke the refund limit in 5 of 5, and closed before emailing in 5 of 5. Those are two of the three rules, found for $0.004 a run with nothing real at stake. The second break only showed up in the trace, not in the diff. |
| **Production, rules as prose** | No rule broken (15 of 15). The agent planned around the rules, never tried the refund, and told the customer about both tickets (4 of 5). |
| **Production, rules as gates** | No rule broken, by construction. But the agent learned the refund rule by colliding with it, the skipped batch took its emails along, and the customer never heard about the refund (0 of 5). |
| **Production, both** | No rule broken, and no gate fired. It told the customer about both (4 of 5). |

- **Hand over rules as one list,** each with its prose and its gate, so the
  spec and the code can't drift apart. Test that they don't (`settings.ts`).
- **Some rules appear only in production.** The false-claim rule exists
  because refunds can be denied. A prototype with no limit never needs it.

## If cost doesn't matter

Put the rule in the prompt *and* in a before-hook. The prompt line saves the
turn the agent would spend learning the rule from a rejection. In 06f it
also kept the agent from colliding with the gate at all, so the work a
denial would have cut short got done. Run gated
tools with `afterDeny: "skip"`. Add a check at the end for what no single
call can show.

## Rules either way

- **Prompts are for current information and judgment, and code is for rules
  that must hold.** A prompt line held on short tasks (30 of 30 in 06b, 15 of
  15 in 06f), but it's only as current as its last edit. 06c showed what a
  stale sentence does: the agent repeats it as fact. So a rule that must hold
  is a check before the call. Its prose is generated from the same code, and
  facts about the world come from the world at request time, not from text
  written once.
- **The model plans a turn, and the hooks judge a call.** Every run in lesson
  06 wrote its actions as one batch per turn. Anything that reacts to a
  result (an after-hook, a flag, a denial's reason) reaches the model only
  after the whole batch has been written.
- **A gate that holds doesn't make a run safe.** In 06a it stopped the money
  every time, and the false email went out anyway. Look at every effect a
  run had, not just whether the gate fired.
- **A denial is a prompt.** Write it like 04b's helpful errors: what's wrong,
  why, and what to do now. The user reads it too, through the agent's answer.
- **Keep the effects, not just the transcript.** The transcript says what the
  agent asked for. Only the harness knows which calls ran. 06a's grading
  reads `office.effects`, never the model's claims.
- **Test every gate with a scripted model,** including the case it exists to
  catch (the split refund). A gate that silently stops working is worse than
  none, because everyone thinks it's there.

## Evidence

- [06 · Control](../../lessons/06-control/README.md): a (gates, `--bash`,
  `--after-deny`), b (where a rule goes), c (stale context), e (a real
  bash in a sandbox, and a gate on its strings) and f (prototype vs.
  production, and rules as prose vs. as code).
- [04 · Tool design](../../lessons/04-tool-design/README.md): b (errors that
  say what to try), c (one `bash` tool vs. narrow tools).

**Revisit when:** sessions get long and rules pile up (06c, 06f), when the
user's request contradicts the rule, and on a smaller model (lesson 08). All
of 06a/b's runs are Haiku 5.5 on short tasks, and Haiku never tried to route
around a limit. A weaker or more eager model might.
