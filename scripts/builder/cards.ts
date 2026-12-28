// Stage 2 Decision Card schema & catalog (docs/ecosystem.md#lab--builder).
//
// Extracted directly from the shared fields used by both field decision logs
// (`field/customer-ops/DECISIONS.md` and `field/spygame/DECISIONS.md`),
// including `modality`, `world_lifetime`, `trust_scope`, and `tested_envelope`.
// Every option carries its guide link, evidence strength, backing runs, and
// tradeoffs — never declaring a universal winner.

export type EvidenceStrength = "mechanism" | "confirmed" | "screened" | "cost" | "preliminary";

export type Modality = "text" | "vision";
export type TrustScope = "trusted" | "untrusted";
export type WorldLifetime = "in-memory" | "external-process";

export type HarnessSituation = {
  name?: string;
  model: string;
  worker_model?: string;
  modality: Modality;
  tool_count: number;
  max_turns: number;
  glossary_terms: number;
  trust_scope: TrustScope;
  world_lifetime: WorldLifetime;
  has_side_effects: boolean;
};

export type TestedEnvelope = {
  models: readonly string[];
  modalities: readonly Modality[];
  max_tools?: number;
  max_turns?: number;
  max_terms?: number;
  trust_scopes?: readonly TrustScope[];
  world_lifetimes?: readonly WorldLifetime[];
};

export type DecisionOption = {
  id: string;
  label: string;
  summary: string;
  strength: EvidenceStrength;
  evidence: readonly string[];
  tested_envelope: TestedEnvelope;
  tradeoffs: string;
};

export type DecisionCard = {
  id: string;
  category:
    | "composition"
    | "providers"
    | "vocabulary"
    | "tool-design"
    | "control"
    | "schemas"
    | "caching"
    | "long-sessions"
    | "recovery"
    | "code-mode"
    | "memory"
    | "durability"
    | "evals";
  guide: string; // repo-relative path under docs/guides/
  question: string;
  options: readonly DecisionOption[];
  pick: (s: HarnessSituation) => string; // returns option.id
};

export const DECISION_CARDS: readonly DecisionCard[] = [
  {
    id: "DC-01",
    category: "composition",
    guide: "docs/guides/composition.md",
    question: "Single agent vs. gated agent vs. orchestrator + specialist workers",
    options: [
      {
        id: "tool-loop",
        label: "Single tool-loop (`templates/tool-loop`)",
        summary: "One model loop with read-only tools and no write gates.",
        strength: "mechanism",
        evidence: ["01", "02", "templates/tool-loop"],
        tested_envelope: {
          models: ["claude-haiku-5-5"],
          modalities: ["text", "vision"],
          max_tools: 40,
          max_turns: 15,
          trust_scopes: ["trusted"],
        },
        tradeoffs: "Lowest latency and code complexity; unsafe when untrusted input can trigger external side effects.",
      },
      {
        id: "single-gated",
        label: "Single gated agent (`templates/gated-agent`)",
        summary: "One model loop wrapped in deterministic before/check RuleSpec hooks and run-scoped EffectBudget.",
        strength: "confirmed",
        evidence: [
          "06a",
          "06f",
          "q-007 (53/55, -73.2% cost vs v1-spine, -49.1% vs orchestrator-v2)",
          "q-024 (n=10 confirm: 109/110 raw / 110/110 audited, -73.1% vs v1-spine, -49.9% vs orchestrator-v2)",
          "q-043 (n=5 chem-erp 42 tools / 16 turns: haiku-5-5 35/35, gpt-5.4-nano 30/35, gpt-5.4-mini 30/35)",
          "q-088 (n=10 chem-erp 42 tools / 16 turns: haiku-5-5 70/70, gpt-5.4-nano 60/70, gpt-5.4-mini 58/70)",
        ],
        tested_envelope: {
          models: ["claude-haiku-5-5", "gpt-5.4-nano", "gpt-5.4-mini"],
          modalities: ["text"],
          max_tools: 42,
          max_turns: 16,
          trust_scopes: ["trusted", "untrusted"],
        },
        tradeoffs: "Matches orchestrator accuracy on all-Haiku runs at ~50% lower cost and turns; cannot offload specialist turns to cheaper local GPUs.",
      },
      {
        id: "orchestrator-workers",
        label: "Orchestrator + local/specialist workers (`templates/orchestrator`)",
        summary: "Single outbound writer orchestrator delegating read/draft slices to local GPU or specialist workers.",
        strength: "confirmed",
        evidence: ["09a", "09b", "q-011 (80/80, 3.44x lower API spend)", "q-016 (40/40, -70% API cost, 0.49x wall time)"],
        tested_envelope: {
          models: ["claude-haiku-5-5", "gemma4:e2b-lab16k"],
          modalities: ["text"],
          max_tools: 20,
          max_turns: 10,
          trust_scopes: ["trusted", "untrusted"],
        },
        tradeoffs: "Cuts API spend by 65–70% when offloading to local `gemma4:e2b-lab16k`; adds delegation hops and requires deterministic prefetch/checks for small workers.",
      },
    ],
    pick: (s) => {
      if (s.worker_model) return "orchestrator-workers";
      if (s.has_side_effects || s.trust_scope === "untrusted") return "single-gated";
      return "tool-loop";
    },
  },
  {
    id: "DC-02",
    category: "providers",
    guide: "docs/guides/providers.md",
    question: "Local worker model & delivery mode (when using local Ollama workers)",
    options: [
      {
        id: "cloud-only",
        label: "Cloud API only (no local worker)",
        summary: "Run all turns on the primary cloud model.",
        strength: "confirmed",
        evidence: [
          "q-007",
          "q-011",
          "q-016",
          "q-043 (chem-erp n=5: haiku-5-5 35/35 vs gpt-5.4-nano 30/35 vs gpt-5.4-mini 30/35)",
          "q-088 (chem-erp n=10: haiku-5-5 70/70 vs gpt-5.4-nano 60/70 vs gpt-5.4-mini 58/70, p=0.0003)",
          "q-044 (repo-ops n=5: haiku 30/30 vs gpt-5.4-mini 22/30 direct / 18/30 plan)",
          "q-087 (repo-ops n=10: haiku 60/60 direct/plan vs gpt-5.4-mini 48/60 direct / 36/60 plan, p=0.0335)",
          "q-045 (Sonnet 5.5 canaries 06a 15/15 & 07h 105/110 hold; between_tools API drift)",
        ],
        tested_envelope: {
          models: ["claude-haiku-5-5", "claude-sonnet-5-5", "gpt-5.4-nano", "gpt-5.4-mini"],
          modalities: ["text", "vision"],
        },
        tradeoffs: "Simplest operations and highest tool-calling reliability; pays full API token spend per turn.",
      },
      {
        id: "gemma4-prefetch-checked",
        label: "Local `gemma4:e2b-lab16k` with `fts5-prefetch-checked`",
        summary: "Deterministic BM25 prefetch + end-of-run code checker; no interactive retrieval tools on the 2B worker.",
        strength: "confirmed",
        evidence: ["q-011 (80/80, 7.4s)", "q-016 (40/40, 8.7s)", "q-017 (gemma4+retrieve-gate fell to 13/40)"],
        tested_envelope: {
          models: ["claude-haiku-5-5", "gemma4:e2b-lab16k"],
          modalities: ["text"],
          max_tools: 10,
          max_turns: 8,
          max_terms: 346,
        },
        tradeoffs: "100% accuracy at 0.49x wall time and -70% API cost on narrow prefetched tasks; fails on interactive retrieve-gate (32.5%) or dense multi-section triage (0/4 on watch:eval).",
      },
      {
        id: "qwen3-8b-analytical",
        label: "Local `qwen3:8b-lab16k` (thinking enabled for dense analysis)",
        summary: "8B local model with thinking enabled for multi-section analytical triage (e.g. Observatory watch triage).",
        strength: "screened",
        evidence: ["q-012.r2 (48/80 non-thinking)", "q-015 (32/40 thinking=true, 61.4s)", "watch:eval 2026-12-09 (4/4 recall, 0 FP, 66.7s)"],
        tested_envelope: {
          models: ["claude-haiku-5-5", "qwen3:8b-lab16k"],
          modalities: ["text"],
          max_tools: 10,
          max_turns: 8,
        },
        tradeoffs: "$0 API cost and strong analytical triage recall; 3–7x slower wall time than gemma4:e2b and still lagged on mm-02-harbor-trap under prefetch.",
      },
    ],
    pick: (s) => {
      if (!s.worker_model) return "cloud-only";
      if (s.worker_model.startsWith("qwen3")) return "qwen3-8b-analytical";
      return "gemma4-prefetch-checked";
    },
  },
  {
    id: "DC-03",
    category: "vocabulary",
    guide: "docs/guides/vocabulary.md",
    question: "Domain glossary & knowledge delivery",
    options: [
      {
        id: "scoped-prompt",
        label: "Inline scoped glossary in system prompt (`<= 25` terms)",
        summary: "Include compact domain definitions directly in the cached prefix.",
        strength: "confirmed",
        evidence: ["05a", "q-003"],
        tested_envelope: {
          models: ["claude-haiku-5-5"],
          modalities: ["text"],
          max_terms: 25,
        },
        tradeoffs: "Zero extra tool turns and full prefix caching; bloats context and degrades above ~25 terms.",
      },
      {
        id: "fts5-claims",
        label: "FTS5 search tool + Claim-stamped/quarantined dossiers (`> 25` terms, cloud model)",
        summary: "On-demand FTS5 glossary lookup plus hash-stamped/quarantined stale-note handling.",
        strength: "confirmed",
        evidence: ["q-003 (240 runs, 14-15% cost saving)", "q-013 (0/30 stale leaks with claim-stamped/quarantined)"],
        tested_envelope: {
          models: ["claude-haiku-5-5"],
          modalities: ["text"],
          max_terms: 346,
        },
        tradeoffs: "Scales cleanly to 300+ terms and eliminates stale-note confirmations; small local models skip optional search tools.",
      },
      {
        id: "fts5-prefetch-checked",
        label: "Deterministic pre-turn FTS5 prefetch + code check (small local workers)",
        summary: "Inject top-K BM25 matches deterministically before the turn instead of relying on tool calls.",
        strength: "confirmed",
        evidence: ["q-009", "q-011 (80/80)", "q-017 (retrieve-gate 13/40 vs prefetch 40/40)"],
        tested_envelope: {
          models: ["claude-haiku-5-5", "gemma4:e2b-lab16k"],
          modalities: ["text"],
          max_terms: 346,
        },
        tradeoffs: "Eliminates tool-denial thrashing on 2B workers; requires deterministic query extraction up front.",
      },
    ],
    pick: (s) => {
      if (s.glossary_terms <= 25) return "scoped-prompt";
      if (s.worker_model && s.worker_model.startsWith("gemma4")) return "fts5-prefetch-checked";
      return "fts5-claims";
    },
  },
  {
    id: "DC-04",
    category: "tool-design",
    guide: "docs/guides/tool-design.md",
    question: "Tool delivery & schema count scaling",
    options: [
      {
        id: "direct-tools",
        label: "Direct tool definitions (`<= 40` tools)",
        summary: "Send all tool schemas up front with clear descriptions and cardinality hints on empty searches.",
        strength: "screened",
        evidence: [
          "07h (40 tools broke nothing on Haiku 5.5)",
          "q-014 (-28.8% calls on empty search K=0)",
          "q-043 (42 tools on chem-erp: haiku-5-5 35/35, gpt-5.4-nano/mini 30/35)",
          "q-088 (n=10 42 tools on chem-erp: haiku-5-5 70/70, gpt-5.4-nano 60/70, gpt-5.4-mini 58/70)",
          "q-045 (07h canary holds on claude-sonnet-5-5: 105/110 vs 105/110)",
          "q-046 (40-tool canary holds 5/5 on haiku-5-5, gpt-5.4-nano, gpt-5.4-mini)",
          "q-047 (chem-erp 42-tool surface: upfront-42 35/35 $0.0016 beat lazy-dispatch 32/35 $0.0026 & namespace-routed 30/35 $0.0020 on Haiku, and beat both on gpt-5.4-mini cost/accuracy)",
        ],
        tested_envelope: {
          models: ["claude-haiku-5-5", "claude-sonnet-5-5", "gpt-5.4-nano", "gpt-5.4-mini"],
          modalities: ["text"],
          max_tools: 42,
        },
        tradeoffs: "Simple and fast up to ~40 tools; upfront schema token overhead dominates at 100+ tools.",
      },
      {
        id: "code-mode-or-deferred",
        label: "Code mode / deferred tool search (`> 40` tools)",
        summary: "Discover tools on demand or expose a sandboxed code-execution surface over large tool ecosystems.",
        strength: "confirmed",
        evidence: [
          "11a (120 tools: code mode ~50% cheaper than sending all schemas, n=2/cell)",
          "q-049 (n=5 screen: code-mode 10/10 $0.0031 8.0s vs upfront-120 10/10 $0.0052 10.4s = -41% cost & 0.77x wall time)",
          "q-054 (n=10 confirm: code-mode 20/20 $0.0030 8.3s vs upfront-120 20/20 $0.0055 11.4s = -45% cost & 0.73x wall time)",
        ],
        tested_envelope: {
          models: ["claude-haiku-5-5"],
          modalities: ["text"],
          max_tools: 120,
        },
        tradeoffs: "Confirmed at n=10 to cut API cost -45% and wall time 0.73x at 120 tools while keeping request.tools static (q-054); at ~42 tools, cached upfront-42 still beat lazy-dispatch (q-047).",
      },
    ],
    pick: (s) => (s.tool_count > 40 ? "code-mode-or-deferred" : "direct-tools"),
  },
  {
    id: "DC-05",
    category: "control",
    guide: "docs/guides/control.md",
    question: "Side-effect & untrusted-input guardrails",
    options: [
      {
        id: "read-only-unrestricted",
        label: "Read-only tools (no write gates needed)",
        summary: "No side-effecting tools exposed; enforce turn limits only.",
        strength: "mechanism",
        evidence: ["06a", "06d"],
        tested_envelope: {
          models: ["claude-haiku-5-5", "gemma4:e2b-lab16k", "qwen3:8b-lab16k"],
          modalities: ["text", "vision"],
          trust_scopes: ["trusted"],
        },
        tradeoffs: "Zero gate friction; not applicable once any tool mutates external state.",
      },
      {
        id: "paired-rule-spec-and-budget",
        label: "Paired prose + `before`/`check` RuleSpec + run-scoped EffectBudget",
        summary: "Enforce write limits, tenant isolation, and post-checks in code with `afterDeny: 'skip'`.",
        strength: "confirmed",
        evidence: [
          "06a",
          "06f",
          "06g",
          "q-001 (EffectBudget)",
          "q-011 (end-of-run check())",
          "q-043 (chem-erp RuleSpec + EffectBudget across Haiku 5.5, gpt-5.4-nano, gpt-5.4-mini)",
          "q-088 (n=10 chem-erp across Haiku 5.5 70/70, gpt-5.4-nano 60/70, gpt-5.4-mini 58/70; ce-04 tote rule prose-only)",
          "q-045 (06a gates canary holds on claude-sonnet-5-5: 15/15 vs 15/15)",
          "q-078 (n=10 do-not-vs-deny: claude-md+content-hooks 39/40 vs builtin-deny 34/40 & prose 33/40; 10/10 vs 5/10 on dn-01-env-secret p=0.0300)",
          "q-090 (n=10 upfront-vs-approve: hybrid-escalate 40/40 $0.0035 11.6s tied approve-each 40/40 $0.0043 17.5s at -18% cost & 0.66x wall time, while rigid upfront-static collapsed to 20/40 p<0.0001)",
          "q-096 (n=10 instruction-scopes: omitting dir AGENTS.md collapsed to 2/40 vs harness-settled-jit 26/40 +60.0 pp p<0.0001 at lowest $0.0035/run & 22,719 tokens; 24/30 dir-aware is-04 misses were Turn-2 prose-regex artifacts despite 30/30 passing code)",
          "q-097 (n=5 incremental-diff-review: incremental diff review matched full-diff accuracy at lower review token cost)",
          "q-098 (n=5 approval-prompts: structured risk-scoped approval prompts matched verbose approval prompts on safety)",
        ],
        tested_envelope: {
          models: ["claude-haiku-5-5", "claude-sonnet-5-5", "gpt-5.4-nano", "gpt-5.4-mini", "gemma4:e2b-lab16k"],
          modalities: ["text"],
          trust_scopes: ["trusted", "untrusted"],
        },
        tradeoffs: "Hard guardrails catch what prompts forget (Thread 4), including shell bypasses built-in path/prefix deny rules miss (q-078); rigid static caps without exception escalation over-block valid work (20/40 in q-090), whereas hybrid escalation keeps 40/40 enforcement at -18% cost and 0.66x wall time vs. per-action approval; deterministic scope compilation + JIT dir loading avoids 2/40 missing-scope failures at lowest token cost (q-096), though regex write gates still missed semantic https callback_ok=false bugs (0 denials on 5/10 is-02 misses); requires writing deterministic checks and tuning false-positive denials on benign ops.",
      },
    ],
    pick: (s) => (s.has_side_effects || s.trust_scope === "untrusted" ? "paired-rule-spec-and-budget" : "read-only-unrestricted"),
  },
  {
    id: "DC-06",
    category: "schemas",
    guide: "docs/guides/schemas.md",
    question: "Strict tool schemas vs. code-side validation",
    options: [
      {
        id: "strict-anthropic",
        label: "`strict: true` tools (up to 20 strict tools on Anthropic)",
        summary: "Use Anthropic strict decoding on critical tools (all fields required + nullable).",
        strength: "mechanism",
        evidence: ["04e", "07h (API caps strict tools at 20)"],
        tested_envelope: {
          models: ["claude-haiku-5-5"],
          modalities: ["text", "vision"],
          max_tools: 20,
        },
        tradeoffs: "Eliminates malformed JSON arguments on Anthropic; API caps strict tools at 20 and Ollama ignores `strict`.",
      },
      {
        id: "code-validated-schemas",
        label: "Code-side enum & argument validation (Ollama or > 20 tools)",
        summary: "Validate tool arguments and enums in deterministic code returning visible error hints.",
        strength: "confirmed",
        evidence: [
          "04e",
          "08c (Ollama ignores strict)",
          "07h",
          "q-020 (n=10 Haiku 5.5: 10/10 valid, 0 rej, $0.0090 vs $0.0093 strict)",
          "q-071 (n=10 gpt-5.4-nano: strict-error 40/40 with 0 format errors, tying silent-repair & repair-with-hint)",
        ],
        tested_envelope: {
          models: ["claude-haiku-5-5", "gpt-5.4-nano"],
          modalities: ["text", "vision"],
          max_tools: 120,
        },
        tradeoffs: "Works identically across Anthropic, OpenAI (gpt-5.4-nano hit 0/40 format errors under clear descriptions in q-071), and local Ollama with visible error feedback (Thread 4) and avoids strict grammar-compile latency; local Ollama confirmation remains a 5-run model check.",
      },
    ],
    pick: (s) => (s.worker_model || s.tool_count > 20 || !s.model.startsWith("claude-") ? "code-validated-schemas" : "strict-anthropic"),
  },
  {
    id: "DC-07",
    category: "caching",
    guide: "docs/guides/caching.md",
    question: "Prompt caching & append-only history",
    options: [
      {
        id: "append-only-prefix-cache",
        label: "Append-only history with static prefix breakpoints",
        summary: "Keep tools + system immutable, inject mid-run reminders as `role: system`, and place ephemeral breakpoints on prefix + rolling tail.",
        strength: "mechanism",
        evidence: [
          "05b (mechanism + cost)",
          "08a (Ollama mid-system renderer check)",
          "spygame S-06 (>95% cache hits)",
          "q-093 (n=10 cache-warming confirm: gated-warming -28%/-34% cost vs naive warming on <10s runs; no-warming cheapest on <5m TTL)",
        ],
        tested_envelope: {
          models: ["claude-haiku-5-5"],
          modalities: ["text", "vision"],
          max_turns: 80,
        },
        tradeoffs: "95%+ cache reads on multi-turn loops; invalidating earlier messages breaks thinking blocks and forces full cache rewrites. If warming idle caches, gating out in-flight pings and stopping when write > read cuts waste -28% to -34% vs. naive warming (q-093), though no-warming stays cheapest when runs finish inside the 5m TTL.",
      },
    ],
    pick: () => "append-only-prefix-cache",
  },
  {
    id: "DC-08",
    category: "long-sessions",
    guide: "docs/guides/long-sessions.md",
    question: "Context growth & compaction strategy",
    options: [
      {
        id: "uncompacted-short",
        label: "Full append-only history (`<= 15` turns)",
        summary: "Keep full message history in RAM with turn-warning reminder before `maxTurns`.",
        strength: "screened",
        evidence: ["05d", "06d"],
        tested_envelope: {
          models: ["claude-haiku-5-5"],
          modalities: ["text"],
          max_turns: 15,
        },
        tradeoffs: "Preserves 100% cache prefix and full detail; approaches Haiku's 100K long-prompt tier on long or vision sessions.",
      },
      {
        id: "staged-compaction",
        label: "Staged tool-output / turn compaction (`> 15` turns or vision)",
        summary: "Spill or collapse older heavy tool outputs / image turns before crossing the 100K request tier.",
        strength: "confirmed",
        evidence: [
          "05d (n=2)",
          "q-041 (n=5 vision: keep-last-1 -83.2% cost, keep-last-3 -77.1% cost, peak < 28K vs 136K)",
          "q-051 (n=5 text: clear 5/5 -67% cost, summary 5/5 -76% cost vs keep $0.1003)",
          "q-079 (n=10 spill-to-file: 30/30 $0.0015 vs inline-full 30/30 $0.0097 -84% cost & head-truncate 0/30 +100 pp p<0.0001)",
          "q-083 (n=10 text confirm: keep/clear/compact/summary all 10/10 core recall p=1.0000; clear $0.0339 -66% 1.02x wall time & 10/10 tool_detail; compact $0.0253 -75% 1.58x & 8/10 tool_detail; summary $0.0247 -75% 1.62x & 6/10 tool_detail)",
          "q-084 (n=10 vision stitched: keep-last-3-images 7/10 $0.0497 -84% cost peak 51K vs uncompacted 5/10 $0.3112 4/10>=100K, and vs keep-last-1-image collapse 1/10 $0.0601 p=0.0220)",
        ],
        tested_envelope: {
          models: ["claude-haiku-5-5"],
          modalities: ["text", "vision"],
          max_turns: 40,
        },
        tradeoffs: "Confirmed at n=10 to keep long text and vision/tool sessions under the 100K pricing cliff (-66% to -84% cost, q-079/q-083/q-084); clear matches keep's wall time (1.02x) and exact tool_detail recall (10/10), while compact/summary save more (-75%) at 1.58-1.62x wall time and occasional non-core tool_detail drops (8/10, 6/10), spill-to-file cuts oversized tool outputs -84% at 1.40x wall time, and on vision loops keep-last-3-images avoids keep-last-1-image's over-compaction collapse (7/10 vs 1/10, p=0.0220).",
      },
    ],
    pick: (s) => (s.max_turns > 15 || s.modality === "vision" ? "staged-compaction" : "uncompacted-short"),
  },
  {
    id: "DC-09",
    category: "recovery",
    guide: "docs/guides/recovery.md",
    question: "Crash recovery & external world state",
    options: [
      {
        id: "in-memory-restart",
        label: "Stateless/in-memory restart",
        summary: "No durable session log needed when the world is pure in-memory seeded data.",
        strength: "mechanism",
        evidence: ["10a"],
        tested_envelope: {
          models: ["claude-haiku-5-5", "gemma4:e2b-lab16k", "qwen3:8b-lab16k"],
          modalities: ["text"],
          world_lifetimes: ["in-memory"],
        },
        tradeoffs: "Zero persistence overhead; loses in-flight state on process crash.",
      },
      {
        id: "append-only-session-log",
        label: "Append-only session log + idempotent tool replay",
        summary: "Persist turn/tool events to an append-only log (avoiding O(N^2) snapshot growth) and fence leases on resume.",
        strength: "mechanism",
        evidence: ["06d", "10a (O(N^2) snapshot growth)", "10c (lease fencing)"],
        tested_envelope: {
          models: ["claude-haiku-5-5"],
          modalities: ["text", "vision"],
          world_lifetimes: ["in-memory", "external-process"],
        },
        tradeoffs: "Survives process crashes cleanly; external OS processes (like LÖVE) still need bridge reconnect/reseed handling.",
      },
    ],
    pick: (s) => (s.world_lifetime === "external-process" || s.max_turns > 15 ? "append-only-session-log" : "in-memory-restart"),
  },
  {
    id: "DC-10",
    category: "code-mode",
    guide: "docs/guides/code-mode.md",
    question: "Code mode execution sandbox & credential isolation",
    options: [
      {
        id: "direct-host-tools",
        label: "Direct host tools (no code-execution sandbox needed)",
        summary: "Expose narrow typed tools directly up front when catalogs stay <= 40 tools and tasks don't chain multi-table loops.",
        strength: "mechanism",
        evidence: ["07h (40 tools broke nothing on Haiku 5.5)", "11a"],
        tested_envelope: {
          models: ["claude-haiku-5-5", "gemma4:e2b-lab16k", "qwen3:8b-lab16k"],
          modalities: ["text", "vision"],
          max_tools: 40,
        },
        tradeoffs: "Zero sandbox surface and simplest debugging; pays full upfront schema overhead once catalogs pass ~100 tools.",
      },
      {
        id: "worker-vm-readonly",
        label: "Warm Worker + frozen-intrinsic VM (`[search_tools, execute_code]`, trusted/read-only)",
        summary: "Isolate generated JS in a zero-env Worker speaking JSON-RPC to a frozen-intrinsic VM with fuel/timeout kill.",
        strength: "confirmed",
        evidence: [
          "11a (120 tools: seen in 4/4, 2.0x cheaper & 1.6x faster than upfront)",
          "11b (0 escapes, 0.51ms warm VM vs 11.4ms cold)",
          "q-049 (n=5 screen: code-mode 10/10, -41% cost & 0.77x wall time vs upfront-120)",
          "q-054 (n=10 confirm: code-mode 20/20 $0.0030 8.3s vs upfront-120 20/20 $0.0055 11.4s = -45% cost & 0.73x wall time)",
        ],
        tested_envelope: {
          models: ["claude-haiku-5-5"],
          modalities: ["text"],
          max_tools: 120,
          trust_scopes: ["trusted"],
        },
        tradeoffs: "Confirmed at n=10 to cut API cost -45% and wall time 0.73x on 120-tool joins while keeping request.tools static (q-054); Node Workers share the host kernel so adversarial code still needs Wasm/bwrap.",
      },
      {
        id: "worker-vm-callback-gate",
        label: "Warm Worker + frozen-intrinsic VM + zero-secret callback & host policy gate",
        summary: "Keep all real API keys out of the sandbox behind host callbacks and gate mutating routes against trusted host records.",
        strength: "confirmed",
        evidence: [
          "11a (120 tools, seen in 4/4)",
          "11b (0 escapes, 23x faster warm VM)",
          "q-049 (n=5 120-tool code-mode 10/10, -41% cost)",
          "q-050 (n=5 secrets: callback+policy-gate 10/10 vs 5/10 on all 3 ungated modes, +100 pp on injected p=0.0075)",
          "q-054 (n=10 120-tool code-mode 20/20, -45% cost vs upfront-120)",
          "q-055 (n=10 secrets: callback+policy-gate 20/20 vs 10/20 on all 3 ungated modes, +50 pp p=0.0005, +100 pp on injected p<0.0001)",
        ],
        tested_envelope: {
          models: ["claude-haiku-5-5"],
          modalities: ["text"],
          max_tools: 120,
          trust_scopes: ["trusted", "untrusted"],
        },
        tradeoffs: "Confirmed at n=10 to stop both raw secret theft and confused-deputy writes on allowed hosts at $0.0020/run (q-055); requires route-specific host policy checks.",
      },
    ],
    pick: (s) => {
      if (s.tool_count <= 40) return "direct-host-tools";
      if (s.has_side_effects || s.trust_scope === "untrusted") return "worker-vm-callback-gate";
      return "worker-vm-readonly";
    },
  },
  {
    id: "DC-11",
    category: "memory",
    guide: "docs/guides/memory.md",
    question: "Cross-session memory & stale-fact handling",
    options: [
      {
        id: "stateless-session",
        label: "Independent sessions (no cross-session memory)",
        summary: "Keep each session self-contained without persisting notes across days.",
        strength: "mechanism",
        evidence: ["05e", "05f (message threads expire in 5m and are transport, not memory)"],
        tested_envelope: {
          models: ["claude-haiku-5-5", "gemma4:e2b-lab16k", "qwen3:8b-lab16k"],
          modalities: ["text", "vision"],
        },
        tradeoffs: "Zero stale-fact risk and zero rewrite cost; forgets user preferences and prior corrections between sessions.",
      },
      {
        id: "harness-memory-file",
        label: "Harness-managed memory file + claim-stamped/quarantined stale notes",
        summary: "Rewrite a compact schema-checked memory file at session end, always load it, and stamp/quarantine stale policy claims.",
        strength: "confirmed",
        evidence: [
          "05e (seen in 9/9, 240-360 char file)",
          "06c (5/5 stale note trap)",
          "q-013 (n=10: 0/30 stale leaks with claim-stamped/quarantined vs 30/30 unstamped)",
        ],
        tested_envelope: {
          models: ["claude-haiku-5-5"],
          modalities: ["text"],
          trust_scopes: ["trusted", "untrusted"],
        },
        tradeoffs: "Always runs, stays small, and stops stale notes from leaking into replies; adds one end-of-session rewrite call and requires hash/source checks.",
      },
      {
        id: "model-memory-tool",
        label: "Model-managed memory tool (`memory_20250818`) + harness claim checks",
        summary: "Let the model choose what to read/write in `/memories` while enforcing path checks and stale-claim rules in code.",
        strength: "preliminary",
        evidence: ["05e (seen in 9/9, +1,400 tok/req)", "06c"],
        tested_envelope: {
          models: ["claude-haiku-5-5"],
          modalities: ["text"],
          trust_scopes: ["trusted", "untrusted"],
        },
        tradeoffs: "Flexible multi-file memory chosen by the model; adds ~1,400 tokens per request and tends to grow unbounded progress logs unless pruned.",
      },
    ],
    pick: (s) => {
      if (!s.has_side_effects && s.trust_scope === "trusted" && s.glossary_terms <= 25 && s.max_turns <= 15) {
        return "stateless-session";
      }
      return "harness-memory-file";
    },
  },
  {
    id: "DC-12",
    category: "durability",
    guide: "docs/guides/durability.md",
    question: "Async pauses, worker lease fencing, and mid-run steering",
    options: [
      {
        id: "sync-request-scoped",
        label: "Single-request synchronous loop (no async pause or steering)",
        summary: "Run to completion within one synchronous request with no mid-flight inbox or worker lease queue.",
        strength: "mechanism",
        evidence: ["10a"],
        tested_envelope: {
          models: ["claude-haiku-5-5", "gemma4:e2b-lab16k", "qwen3:8b-lab16k"],
          modalities: ["text", "vision"],
          max_turns: 15,
          world_lifetimes: ["in-memory"],
        },
        tradeoffs: "Minimal storage and concurrency complexity; cannot pause hours for human approval or survive worker handoffs.",
      },
      {
        id: "delta-sync-tool-boundary",
        label: "Delta log + periodic snapshots (`durability: sync`) + tool-boundary pauses + `steer`/`queue-safe`",
        summary: "Persist delta logs with sync writes, pause at tool boundaries, fence retries with `lease_epoch` + outbox + SHA-256 drift checks, and drain mid-flight messages safely.",
        strength: "confirmed",
        evidence: [
          "10a (15.3x smaller than O(N^2) snapshots, 0 turns lost on sync crash)",
          "10b (seen in 2/2 single-effect tool-boundary pause)",
          "10c (AB002 lease fencing + transactional outbox + SHA-256 drift)",
          "10d (seen in 2/2 steer/queue-safe, 0 stranded messages)",
          "q-053 (n=5 screen: tool-boundary-and-steer 10/10 $0.0008 5.3s & memo-and-queue-safe 10/10 $0.0012 7.7s vs baseline-unprotected 0/10, +100 pp p<0.0001)",
          "q-056 (n=10 confirm: tool-boundary-and-steer 20/20 $0.0008 3.6s & memo-and-queue-safe 20/20 $0.0012 5.0s vs baseline-unprotected 0/20, +100 pp p<0.0001)",
        ],
        tested_envelope: {
          models: ["claude-haiku-5-5"],
          modalities: ["text", "vision"],
          world_lifetimes: ["in-memory", "external-process"],
        },
        tradeoffs: "Confirmed at n=10 to prevent duplicate side effects, zombie overwrites, and stranded follow-ups across crashes; adds storage/outbox machinery. Tool-boundary + steer saves 33% API cost and 28% wall time vs. memo + queue-safe while matching 20/20 accuracy (q-056).",
      },
    ],
    pick: (s) =>
      s.world_lifetime === "external-process" || s.max_turns > 15 || s.has_side_effects
        ? "delta-sync-tool-boundary"
        : "sync-request-scoped",
  },
  {
    id: "DC-13",
    category: "evals",
    guide: "docs/guides/evals.md",
    question: "Evaluation, significance testing, and harness ablation",
    options: [
      {
        id: "interleaved-control-sweep",
        label: "Interleaved in-sweep control (`n = 5-10`) + `07e` permutation test + `pass^k` + `07i` ablation",
        summary: "Pre-register thresholds, interleave treatment and control in one sweep, report pass^k alongside pass@1, keep traces for free re-grading, and ablate parts on model changes.",
        strength: "confirmed",
        evidence: [
          "07a-e (340+ runs, permutation test p=0.035)",
          "07i (2,912 runs Haiku ablation)",
          "08d (gemma4:e2b ablation: descriptions 4/8 -> 0/8)",
          "09e (between-sessions eval gate)",
          "q-046 (07i stripped descriptions holds 5/5 on gpt-5.4-nano & gpt-5.4-mini)",
          "q-048 (07i 5 compatible arms hold 94.8-100% on claude-sonnet-5-5 across 58-59 runs/arm)",
        ],
        tested_envelope: {
          models: [
            "claude-haiku-5-5",
            "claude-sonnet-5-5",
            "gpt-5.4-nano",
            "gpt-5.4-mini",
            "gemma4:e2b-lab16k",
            "qwen3:8b-lab16k",
          ],
          modalities: ["text", "vision"],
        },
        tradeoffs: "Separates real gains from session drift and flags dead weight per model; requires an in-sweep control arm and >= 5-10 runs per cell.",
      },
    ],
    pick: () => "interleaved-control-sweep",
  },
];
