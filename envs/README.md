# envs

Domains: the worlds agents act in. Each folder is one environment, with its
data or state, the tools onto it, and questions whose answers the harness can
check.

```
envs/
  desk/          the support desk from lesson 04 (used by lessons 04 and 05)
    desk.ts        seeded tickets, the ID format, graded questions, and what the
                   tools return. Never imports an SDK.
    tools.ts       the narrow tools (list, count, get, search) and their
                   executor. Anthropic-shaped.
  spygame/       PATH//HACK behind three bridges, and the tools onto them. The
                 harness that plays it is in field/spygame/
  customer-ops/  Phase 3 multi-tenant SaaS accounts, ledger, telemetry, scoped
                 glossaries, and tenant-isolated tools (`envs/customer-ops/README.md`)
```

## How this differs from `kit/`

`kit/` is domain-agnostic: the loop, traces, fakes and `measure` work the same
whether the agent is reading tickets or playing a game. An env is the
opposite. It's everything that's specific to one world, and a harness for a
different world won't need it.

- **Dependencies point one way.** Envs import the kit. The kit never imports
  an env (`kit/kit.test.ts` enforces this), and envs never import each other.
- **Same bar as the kit.** Code moves here when a second lesson, experiment or
  field harness needs it. Until then it stays where it was written.
- **Keep the data provider-neutral.** The tool definitions go in their own
  file, so a second provider only has to replace that file.

## Expected next

- **spygame** (Phase 2): the adapter onto the game, its tools, and the
  feature map.
- **customer-ops** (Phase 3): customers, tickets, and the shared glossary.
  The glossary *mechanism* from lesson 05 (lookup, the contract with the
  data) isn't domain-specific, so that part may belong in the kit when it's
  needed again.
