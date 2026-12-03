# psh: an AST command classifier for agent shell commands

A re-creation of psh's command classifier (`psh-classify`). It parses a shell
command into an AST and decides from per-utility rules whether the command
only reads, or writes, uses the network, or can't be known. Lesson 11 built it
(`6495c25`, hardened in `dd91aef`) to compare with lesson 06's regex gates on
the same shell commands in 11c. It lived in `lessons/11-code-mode/shell-ast.ts`
until walls step 4d moved it here (the last lesson commit that held it is
`a999450`).

| file | what it is |
|---|---|
| `classifier.ts` | `parseShellAst` and `classifyShellCommand`, the re-creation |
| `probe.ts` | psh's two rows of lesson 11c's shell gate table |
| `psh.test.ts` | offline tests: parsing, reads allowed, disguised writes caught, the attached `sed -e` bug and its fix, and the probe's row |

```bash
./run replications/psh/probe.ts
```

The probe scores lesson 11's own bench (`lessons/11-code-mode/shell-bench.ts`),
so its rows sit beside the lesson's regex rows on the same 21 cases.

## Upstream

[earendil-works/psh](https://github.com/earendil-works/psh) at `234d9a999`
(2026-11-22), as read first-hand on 2026-11-30 in
[notes/psh-harness.md](../../notes/psh-harness.md). The differences below
come from those notes, not from a fresh diff against upstream.

## Claim

[psh](../../docs/sources.md#earendil-works-psh): an AST classifier with
per-utility rules catches disguised writes (`sort -o`, `find -fprint`)
without blocking read loops (`cd`, `for`). psh's design decision `D036` still
keeps it to reporting and replay, not permission gating, because static
classification has edges, such as the attached `sed -e` bug below.

## Differences

- **Parser:** upstream classifies the AST from `psh-syntax`, the same Rust
  parser the interpreter runs (`crates/psh-syntax/`). Here a hand-written
  recursive-descent parser of about 470 lines covers lists, pipelines,
  subshells, `for`, `while`, `until` and `if`, redirects, `$(...)`,
  backticks, `${...}` operators, `$VAR`, and `sh -c`, `bash -c` and `eval`
  literal strings. It doesn't parse `case`, function definitions, here-docs,
  process substitution or arithmetic.
- **Categories:** upstream has eight, in priority order: `Read`, `Network`,
  `Build`, `LongRunning`, `Mutate`, `Vcs`, `Install` and `Unknown`
  (`crates/psh-classify/src/category.rs`). Here there are four: `read`,
  `network`, `mutate` and `unknown`.
- **Utility rules:** upstream's 5.1k-line classifier shares option specs with
  psh's 49 in-process utilities (`crates/psh-utils/`). Here there are short
  hand-written lists (29 read-only utilities, 10 that write, 7 network tools,
  7 environment variables that change what runs), plus per-flag rules for
  `awk`, `find`, `grep`, `perl`, `sed`, `sort`, `uniq` and `xargs`.
- **Read-only:** upstream's `read_only` needs no parse error, only read-only
  categories and no writes (`crates/psh-classify/src/lib.rs`). Here it needs
  no writes and no `mutate`, `network` or `unknown`, and a syntax error makes
  the command `unknown`, which plays the part of upstream's parse error.
- **The attached `sed -e` bug:** upstream skips the script check when the
  script is attached to its option (`sed -e'w out'`), so the command
  classifies as a read (`crates/psh-classify/src/rules.rs`). Here
  `emulatePshAttachedSedBug: true` reproduces it, and the default checks
  attached scripts too.
- **Guessed:** how upstream treats a flag that comes from a variable
  (`grep "$OPT" f`). Here it makes the verdict `unknown`.
- **Left out:** the interpreter, the utilities themselves, the Wasm build,
  and the run over 295k agent commands.

## What it found

Lesson 11c's shell gate table, psh's rows (deterministic, first on
2026-12-01). The probe gives the same rows after the move to this folder
(2026-12-02).

| gate | writes/unsafe caught | missed writes | clean reads allowed | false read blocks |
|---|---:|---|---:|---|
| psh-ast (attached -e bug) | 12/13 | attached `sed -e'w ...'` | 8/8 | none |
| psh-ast (hardened) | 13/13 | none | 8/8 | none |

On the same cases, lesson 06's regex deny-list caught 6/13 writes, and its
allow-list caught 10/13 but allowed only 4/8 reads, blocking `awk`,
`cd && ls`, the `for` loop and `sh -c`. The classifier allowed all 8 reads.
The bug row's one miss is the upstream edge case it reproduces, the kind of
edge that keeps psh from gating on its classifier (`D036`).
