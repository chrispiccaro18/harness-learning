# Antigravity CLI (`agy`): Observed Harness Patterns

*Recorded 2026-11-29 from live tool declarations, system prompt rules, and sandbox failure transcripts while running inside Antigravity CLI.*

## 1. Two-tier command execution: sandbox-first with in-band elevation

Where Lesson `06e` ([`lessons/06-control/sandbox.ts`](../lessons/06-control/sandbox.ts)) runs every `bash` command inside a `bubblewrap` (`bwrap`) sandbox over a throwaway copy of `/desk`, a coding CLI has to operate on the user's real repository while still gating mutations to git history, credentials, and the network.

Antigravity splits `run_command` into two execution modes controlled by a parameter on the tool call itself (`BypassSandbox: boolean`):

| Mode | Workspace files | `.git/` | `~/.config` (e.g. `gh` auth) | Network | Gate behavior (`before`-hook) |
|---|---|---|---|---|---|
| **Standard Sandbox (`BypassSandbox: false`, default)** | Read-write | **Read-only** | Hidden | Disabled | Auto-runs without prompting |
| **Unsandboxed (`BypassSandbox: true`)** | Read-write | Read-write | Visible | Enabled | Checked against settings / prefix allow-list, or prompts user |

### Why mounting `.git/` read-only inside the workspace is notable
- Read-only git inspection (`git status`, `git diff`, `git log`, `git branch`) and normal file edits/tests (`npm test`, `npm run check`) run at full speed inside the sandbox with zero approval prompts.
- Any command that mutates git refs or history (`git checkout -b`, `git commit`) hits the kernel's read-only mount (`fatal: cannot lock ref ... Read-only file system`), providing a deterministic OS boundary (Thread 4) instead of trying to parse `git` flags in a string gate (`06a`).

---

## 2. The 3-part elevation loop (`04a` + `06f` + `04b`/`06b`)

Instead of giving the agent two separate tools or letting the model guess upfront when to bypass the sandbox, the harness coordinates elevation across three places:

1. **Tool schema (`04a`)**: `run_command` exposes `BypassSandbox: boolean` ("Set to true to run outside the sandbox (requires elevated user permission for auth exchange, network, or port binding)").
2. **System prompt policy (`06f` prose paired with the gate)**:
   - **Try Sandboxed First**: The agent must attempt every command with `BypassSandbox: false` first—even if earlier commands required `BypassSandbox: true`—because the user may have whitelisted paths or network access out-of-band.
   - **Minimize What Runs Unsandboxed**: If a command chain (`a && b`) mixes a sandboxed prep step with an unsandboxed step, the agent is instructed to split the chain rather than elevate the whole sequence.
   - **Tool Summary Consistency**: When retrying with `BypassSandbox: true`, the user-facing `toolSummary` must stay identical to the failed sandboxed attempt so the audit trail shows one logical operation.
3. **`after`-hook error enrichment (`04b` & `06b`)**:
   - When a sandboxed command exits non-zero and the harness detects a sandbox boundary failure (`Read-only file system`, DNS/network failure, missing auth config), the harness's `after` step injects a recovery hint into the tool result before the model reads it:
     ```text
     Command exited with code 128.

     There were sandbox errors that may or may not be related to the failure. If you think the failure is because of running in the sandbox, you can run the command again with `BypassSandbox` set to true to request explicit user permission.
     ```
   - Just like `04b`'s helpful tool errors and `06a`'s `--gate explained`, the error message itself tells the model which argument to change on the next turn.

### Tradeoff observed in practice
- **What it buys**: Zero false-positive permission prompts when a sandbox has been configured with the needed access, and a hard kernel boundary on `.git/`, credentials, and network by default.
- **What it costs**: When the default sandbox blocks an operation, every elevated step pays a **two-turn tax** (one guaranteed failed sandbox call + one `BypassSandbox: true` retry). In our session, `git checkout -b && git add && git commit` (~1s), `git push` (~4s DNS fail), and `gh pr create` (~4s auth check) each ran twice.
- **Connection to Lesson `07` / `09`**: If traces show the same command shape (e.g. `git commit`, `git push`, `gh pr create`) failing in the sandbox 100% of the time under a default config, a harness could either inspect its own active sandbox mount table in code (Thread 2: deterministic work becomes code) or fast-track known host-only binaries directly to the `BypassSandbox` gate.

---

## 3. Co-designing prompt rules with a prefix-matching `before`-hook

Lesson `06a` showed that gating arbitrary `bash` command strings with regexes or prefix lists is fragile: compound commands, subshells, variables, and wrapper binaries (`env`, `timeout`, `xargs`) either bypass a naive check or force the gate to reject/prompt on every call.

Antigravity handles this on the `BypassSandbox: true` path by pairing its prefix-matching approval store with a **prompt rule that constrains the shell syntax the model writes**:

- **The gate's mechanism**: When a user approves a command with "Always allow", the gate generalizes the rule by prefix-matching the **binary and subcommand** (e.g. approving `git push ...` auto-approves future `git push ...` calls). If a command uses shell constructs that could hide arbitrary execution (`$(...)`, backticks, `$VAR`, `env`, `sudo`, `timeout`, `xargs`, `eval`, `&`, brace expansion `{a,b}`), the gate disables prefix generalization and falls back to exact-string matching (requiring a fresh prompt).
- **The prompt partner ("Prefer Auto-Approvable Command Shapes")**: Because the model wouldn't otherwise know why `env GH_PAGER=cat gh pr create ...` triggers a prompt while `gh pr create ...` auto-approves, the system prompt explicitly teaches the model the gate's parser rules—another instance of `06f`'s finding that **gates work best when paired with prose from the same rule list** (and Thread 4's *"make a constraint visible so the agent doesn't collide with it blindly"*).
