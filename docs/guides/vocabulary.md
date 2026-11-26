# Vocabulary: people's words vs. the data's

**The question:** a customer says "Juniper", "account AC-7731" or "timing
out". The data says `area: export`, `customer: Etna Foods`, and "timed out" /
"timeout" / "times out". Where does the translation live?

**Short answer:** put in the prompt what the model *doesn't know it doesn't
know* (how your data words things), put behind a tool what it will recognize
as unfamiliar (product names, codes), and let code do anything with one
right answer (formats).

## Options

| | use it when | avoid it when | cost |
|---|---|---|---|
| **Nothing** | The words are everyday ones ("signing in", "unresolved"). The model translates those itself. | Any private name or code. The model fails either safely ("couldn't find AC-7731") or silently (a confident "0" for Juniper). | none |
| **Glossary in the prompt** | It's small, or it describes how your data words things. Best accuracy and fewest turns. | It's big and uncached: every token is sent on every turn. | grows with its size × turns. Uncached, it stops being cheapest at roughly 1,600 tokens (an estimate from two batches). Cache it (see [caching](caching.md)). |
| **Lookup tool** | It's big, and its entries look unfamiliar (product names, account codes, jargon), so the model knows to look them up. | The term looks like plain English. The model never looked up "timing out", and missed "times out". | flat, whatever the glossary's size |
| **Forgiving tools** (take people's words and say how they read them) | The mapping has one right answer that code can compute: ID formats, field values, every wording of a phrase. | You can't say how you read the input. A silent guess is worse than an error. | none extra, but a word only resolves in the field it's given |

## If cost doesn't matter

Put the whole glossary in the prompt, cache it, and keep forgiving tools as
well. Cached, even an 11k-token glossary was cheaper than an uncached lookup
tool. The forgiving tools catch whatever the prompt doesn't.

## Rules either way

- **Formats belong in code, from one source.** When you own both sides,
  generate the format and parse it with the same code (`formatId` /
  `parseId` in `envs/desk/desk.ts`), and test that they round-trip. Shared
  code keeps the running system in step. It doesn't fix data already stored.
- **Aliases are data, and renaming a stored value is a migration.** Adding
  "Juniper Pro" is an edit to `glossary.json`. Renaming `export` changes the
  tickets, the schemas, the glossary and every trace that says `export`.
- **Test the glossary against the data.** A contract test catches a value
  that doesn't exist, a wording no record uses, or a word listed twice. It
  can't catch a mapping that's wrong but valid ("Juniper" → `billing`), or a
  wording that's missing.
- **Record the glossary's version in each trace's `env`,** so you can tell
  which glossary a run saw.
- **When a forgiving tool can't read a word, say where it belongs.** "Can't
  tell what customer 'Juniper' means" cost the model extra turns. "Juniper
  means area = export" would have saved them.
- **Make the gap visible.** A structured answer with a null and a list of
  assumptions turned "0" into "treated Juniper as a customer name": something
  a harness can act on (see [schemas](schemas.md)).

## Evidence

- [05a · Glossary](../../lessons/05-context/README.md#a--glossary): four
  placements × five questions × 3 runs, and the 300-entry filler runs.
- [04b · Errors](../../lessons/04-tool-design/README.md#b--errors): "ticket 12"
  vs. `T-0012`, and forgiving vs. helpful errors.
- [05c · Structured outputs](../../lessons/05-context/README.md#c--structured-outputs):
  what the answer says when the model doesn't know a word.

**Revisit when:** a weaker model (lesson 08) may need everyday words spelled
out too. Phase 3's shared glossary will be the first real test of a big one.
