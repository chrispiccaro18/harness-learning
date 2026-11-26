# Prompt caching

**The question:** the same large prompt goes out on every request (a system
prompt, a glossary, tool definitions). How do you pay for it once, and what
breaks that without telling you?

**Short answer:** put one cache marker at the end of the part that's shared
(usually the system prompt), keep everything that changes per request at
the end of the prompt, and test that the prefix never changes.

## Options

| | use it when | avoid it when | measured (vs. no caching) |
|---|---|---|---|
| **A marker on the system prompt** | The default: a prefix of 512+ tokens shared by requests less than 5 minutes apart, whether they're one conversation or many. | The prefix changes per request, or is under 512 tokens (no error, it just never caches). | **29%**. Written once, read on every later request. |
| **Automatic caching only** (top-level `cache_control`) | One long conversation, like an agent loop, where the transcript is the big part. | Many short conversations sharing a system prompt. The marker lands on the question, so each new question writes the whole prompt again. | 69% |
| **Both** | Long agent loops that share a big system prompt: the system marker gives every conversation a read point, and automatic caching covers the growing transcript. | Never worse in what we measured, but no better in 2-turn conversations. | 29% |
| **No caching** | The prompt differs from the first token every time, or requests are more than 5 minutes apart (unless you use the 1-hour TTL). | Anything with a big shared prefix. | 100% |

## If cost doesn't matter

Cache anyway: it's also faster, and it's what makes a big glossary in the
prompt practical ([vocabulary](vocabulary.md)). Use both markers, and the
1-hour TTL if traffic has gaps.

## Rules either way

- **Order the prompt by how often things change.** Tools, then system, then
  messages, and the stable parts first. A time, a request ID or a user name
  in the system prompt invalidates everything after it. If the model needs
  the time, send it at the end (a `role: "system"` message after the
  question).
- **Serialize deterministically.** The tools come first, so their order
  decides everything. Sort them, and never build them from something whose
  order varies.
- **A broken cache costs more than no cache.** A timestamp at the top cost
  123% of uncached: every request paid the 1.25× write price and none read.
  Nothing errored, and every answer was right.
- **A partial hit rate is a symptom too.** A tool order with four
  possibilities hit 6 of 10 times. That's easier to miss than zero.
- **Test the prefix, don't hope.** A fake-model test that the tools and
  system are byte-identical on every request, and that the history only
  grows, catches both invalidators for free (`lessons/05-context/context.test.ts`).
- **When reads drop, diff consecutive requests** in render order (tools,
  system, messages). The first difference is the invalidator.
- **Read the usage fields.** Total prompt = `input_tokens` +
  `cache_creation_input_tokens` + `cache_read_input_tokens`. `input_tokens`
  alone is only the uncached part.

## Evidence

- [05b · Caching](../../lessons/05-context/README.md#b--caching): six variants
  on an 11k-token prefix, five questions each, with per-request detail.

**Revisit when:** conversations get long (lesson 05's window-filling script),
or a provider without prompt caching enters the picture (lesson 08).
