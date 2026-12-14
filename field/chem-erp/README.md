> Forked from `templates/gated-agent` at commit `3d95387`, on 2026-12-14.
> Kit dependencies (`sha256[:12]`): `kit/anthropic/blocks.ts@b034220965c1`, `kit/anthropic/client.ts@c9faf5effed5`, `kit/anthropic/fakes.ts@34dcbd9edbba`, `kit/anthropic/gated.ts@775fb41322d2`, `kit/anthropic/loop.ts@baaac03803b5`, `kit/anthropic/trace.ts@e397b964492c`, `kit/diff.ts@c8c2f75f50a5`, `kit/jsonl.ts@54fa10c3287d`, `kit/term.ts@9d921255454f`
> What's changed in the template since: `git log 3d95387..HEAD -- templates/gated-agent`
> Compare with it now: `diff -r templates/gated-agent field/chem-erp`

# chem-erp

Scaffolded by Builder v1 from `templates/gated-agent`.

## Files

- `DECISIONS.md` — Decision Log & open gaps from Builder v1
- `harness.lock.json` — Pinned template commit and transitive `kit/` file hashes for PR-gated upgrades
- `episodes.ts` — PII-free sidecar `episodes.jsonl` helper (`human_override`, `rule_outcomes` dead-rule tracking, `verdict`)
- `versions.jsonl` — Append-only harness version log (initial `built` entry)
- `harness.test.ts` — Offline fake-model starter tests (`node --test harness.test.ts`)

## Verify

```bash
node --test field/chem-erp/harness.test.ts
```
