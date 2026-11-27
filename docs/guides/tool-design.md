# Tool design: what the agent can see and do

**The question:** the model only perceives the world through tool results
and only acts through tool calls. How broad should the tools be, what should
they return, and how should they fail?

**Short answer:** narrow tools with typed inputs. Add one built for the job
when a question is common. Errors should say what to do next, and results
should be one line per item with a count first.

## How broad

| | use it when | avoid it when | measured (open bugs per customer) |
|---|---|---|---|
| **One general tool** (`bash`) | Prototyping, or open-ended exploration you can't predict. Cheapest to declare. In a sandbox, real bash beat the fake one: 6 failed commands in 10 runs against 24, and shorter runs (06e). | You need to gate, log or check what it does: every call is one opaque string. It also loses track of state (`cd`), with real bash too. | fake shell: 3 of 3 right (04), 5 of 5 (06e), 5–9 turns, $0.0012–0.0029. Real bash: 5 of 5, 3–7 turns, $0.0008–0.0018. |
| **Narrow tools** (list, get, search, count) | The default: typed inputs the harness can check, and a description per job. | Search depends on wording: it missed "times out" in 4 of 9 runs. | 3 of 3, 2 turns, $0.0005 |
| **A tool built for the job** | A question you ask all the time. | Questions it wasn't built for: without search, it read all 40 tickets, which won't scale to 4,000. | 3 of 3, 2 turns, $0.0003 |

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

## What it returns

- **Lines, not JSON.** JSON cost about 4× more for the same tickets, and a
  result is paid for again on every later turn.
- **A count first** ("18 tickets matching …"), so the model never counts
  lines.
- **Paging only helps when the model can stop early.** When it needed
  everything, it fetched every page in one turn.
- **Let code count.** Haiku counted 400 tickets right, but spent 3,700–7,800
  output tokens doing it. A count tool did it for about 220.

## Rules either way

- **Every part of a tool is a prompt:** the name, the description, the
  schema, the errors and the results.
- **A tool is a session if it has state.** The model will forget the state
  (`cd`) and spend turns finding out where it is.
- **Read the failing traces, not just the score.** A batch can go 3 of 3,
  then 0 of 3, then 3 of 3. The 0 of 3 was a real bug, and the trace was the
  only place that showed it.

## Evidence

- [04 · Tool design](../../lessons/04-tool-design/README.md): b (errors),
  c (one tool vs. many), d (result formats), e (strict order).
- [06e · A real bash, in a sandbox](../../lessons/06-control/README.md#e--a-real-bash-in-a-sandbox):
  the fake shell against real bash, on 04's questions.

**Revisit when:** running a tool twice safely (lesson 06d), and in the
spygame, where a fake shell may be the right tool. *Updated after 06a:* tools
that change state now have their own guide, [control](control.md). This one
changed only to add the bash-gate numbers to "If cost doesn't matter". Its
recommendation (narrow tools, `bash` for prototyping only) stands, and now
has a second reason behind it.
