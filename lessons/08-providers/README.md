# 08 · Providers: what changes when the model isn't Claude?

Swapping the model behind the `Model` seam (`kit/anthropic/fakes.ts`) shows
which parts of a harness are truly model-independent and which ones quietly
rely on Anthropic-specific behavior.

Ollama v0.40+ serves an Anthropic-compatible endpoint at
`localhost:11434/v1/messages`, so `kit/ollama/` plugs into `runAgent`,
`measure`, `recording`, and lesson 07's eval runner without inventing a
provider-agnostic message format first. Keeping `kit/ollama/` next to
`kit/anthropic/` lets two concrete providers show what (if anything) should
become neutral.

| file | shows |
|---|---|
| `a-probe.ts` | Inspects installed Ollama models (`/api/tags`, `/api/show`) and probes top-level `system`, mid-conversation `role: "system"` (`in-place` vs `as-user` and KV cache impact), tool calling, and thinking blocks. |
| `b-compat.ts` | Wraps `fetch` (like 03d) to show the exact wire request after `adaptRequest`, what Ollama's compatibility layer drops or changes (`strict`, `cache_control`, unsigned thinking, usage fields), and normalized usage. |

```bash
npm test                                                               # offline unit tests, including kit/ollama/ollama.test.ts
./run lessons/08-providers/b-compat.ts --offline                       # inspect wire diffs & compat notes with no server
./run lessons/08-providers/a-probe.ts --list                           # list installed Ollama models and capabilities
./run lessons/08-providers/a-probe.ts --model qwen3:4b                 # probe Qwen3 4B live
./run lessons/08-providers/a-probe.ts --model gemma4:e2b               # probe Gemma 4 E2B live
./run lessons/08-providers/b-compat.ts --model qwen3:4b                # live wire + compatibility report
```

## What we found

Initial live probe on `qwen3:4b` (2.50 GB, 4.0B, `capabilities: completion, tools, thinking`) on 2026-11-30 (CPU-only, Ollama `localhost:11434/v1/messages`):

- **Mid-conversation `role: "system"` blew away Qwen3's KV cache when sent in-place.** On a ~480-token primed prefix:
  - `in-place`: `input_tokens = 469`, `cache_read_input_tokens = 13` (32.5s) — only 13 tokens came from cache because the renderer hoisted the system turn to the top of the prompt. In its thinking block, the model even treated the override as older history (*"Looking back at the history, I see they had a very specific instruction…"*).
  - `as-user`: `input_tokens = 37`, `cache_read_input_tokens = 449` (23.3s) — 92% of the prompt came from KV cache, and the model treated `[system]` as a current override.
- **Thinking is on by default and unsigned.** Every reply included a `thinking` block with no `signature` field (`[response:unsigned_thinking]`), so those histories cannot be replayed back to Anthropic's API. At `max_tokens: 256`, `qwen3:4b` spent the whole budget thinking and stopped with `stop_reason: "max_tokens"` and zero text blocks; `a-probe.ts` now uses `max_tokens: 1024`.
- **`runAgent` tool calling worked end-to-end.** With `lookup_code` (`strict: true`, which Ollama accepted with HTTP 200 and ignored), `qwen3:4b` called `lookup_code({ project: "apollo" })` on turn 1 (`33.1s`) and returned `APOLLO-42` on turn 2 (`22.2s`, `cache_read_input_tokens = 150`).
- **Usage fields:** Ollama reported `input_tokens`, `output_tokens`, and `cache_read_input_tokens`, and omitted `cache_creation_input_tokens` and `output_tokens_details` (normalized to `null` by `normalizeResponse`).
- **Next probe:** `gemma4:e2b` (4.59 GB, `completion, vision, audio, tools, thinking`) is pulled and ready to run `./run lessons/08-providers/a-probe.ts --model gemma4:e2b` to contrast its `in-place` renderer against `qwen3:4b`.

## Try

1. Run `b-compat.ts --offline` and compare `--policy in-place` vs `--policy as-user`.
2. Run `a-probe.ts --model qwen3:4b` and `a-probe.ts --model gemma4:e2b` and compare `mid cache_read` between `in-place` and `as-user`.
3. Look at the recorded trace in `traces/raw/probe-*.jsonl`: compare its `content` blocks and `usage` fields against one of `traces/golden/`'s Anthropic traces.

## Break it

1. Send a tool with `strict: true` and an invalid enum or missing required field to a local model — without Anthropic's constrained decoding, what does the model emit, and does `runAgent` recover via tool error results?
2. Take a trace recorded from Ollama that contains a `thinking` block (with `signature: ""`) and try replaying that history into Anthropic's API — observe why unsigned thinking blocks cannot cross provider boundaries.
3. Point `a-probe.ts` at a `.Prompt`-only model (such as `xhisper-cleanup-1:latest`) and watch the top-level `system` prompt vanish with HTTP 200 and no error.

## Persist vs. iterate

- **Persists:** `kit/ollama/`'s `Model` adapter, per-model `MidSystemPolicy` findings, and the fake-`fetch` tests in `kit/ollama/ollama.test.ts`.
- **Iterates:** probe prompts, model choices, and local eval sweeps.

## Journal prompts

- Which Anthropic-specific features (`strict`, `cache_control`, thinking signatures, mid-conversation `role: "system"`) did your harness actually depend on, and which ones degraded silently?
- When is an Anthropic-compatible endpoint (`localhost:11434/v1/messages`) worth its tradeoffs versus writing a native provider adapter?
- After seeing two providers side by side (`kit/anthropic/` and `kit/ollama/`), what—if anything—has earned a move into neutral `kit/`?
