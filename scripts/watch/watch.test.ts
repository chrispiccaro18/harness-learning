import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { reply, scripted } from "../../kit/anthropic/fakes.ts";
import { collectRepoSignals, nextCursorFromSignals } from "./collect.ts";
import { appendDecision, appendMemoryEvolutionLine, loadSettledIds } from "./decisions.ts";
import { buildTier2Dossier, renderDossierMarkdown } from "./dossier.ts";
import { gradeTriage } from "./eval-triage.ts";
import {
  classifySubsystem,
  determineEscalationTier,
  filterCodeCompare,
  filterIssues,
  filterPullRequests,
  filterReleases,
  isWatchedPath,
  matchesAnyGlob,
} from "./filter.ts";
import { parseGitNumstatLog, type GitMirrorClient } from "./git-mirror.ts";
import { type GitHubClient, parseCurlResponse } from "./github.ts";
import { buildHandoffPacket, formatFilePatchesBudgeted, inferIntegrationTarget, renderHandoffMarkdown } from "./handoff.ts";
import {
  analyzeCrossRepoTelemetry,
  clusterFindingsByTheme,
  extractKnownPatternSlugs,
  extractRevisitWhenTriggers,
  extractRevisitWhenTriggersFromJsonl,
  loadLatestHandoffPackets,
  renderMetaMarkdown,
  synthesizeCrossRepoMeta,
  VALID_INTEGRATION_TARGETS,
} from "./meta.ts";
import { buildDigestJson, renderDigest } from "./render.ts";
import { buildTriageUserPrompt, extractJsonObject, extractSourcesSection, summarizePatternsIndex, triageRepoSignals } from "./triage.ts";
import type {
  GitHubCompareResult,
  GitHubIssue,
  GitHubPullRequest,
  GitHubRelease,
  WatchDefaults,
  WatchedRepo,
} from "./types.ts";

const DEFAULTS: WatchDefaults = {
  pr_lookback_days: 7,
  issue_lookback_days: 14,
  pr_min_comments: 4,
  issue_min_comments: 5,
  issue_min_reactions: 5,
  architecture_labels: ["rfc", "architecture", "breaking"],
  bot_authors: ["dependabot[bot]", "renovate[bot]"],
  max_code_files_in_prompt: 20,
  max_patch_chars_per_file: 500,
  max_prs_in_prompt: 10,
  max_issues_in_prompt: 5,
  tier1_min_score: 5,
  tier2_min_score: 25,
  max_top_prs_for_dossier: 3,
};

const REPO: WatchedRepo = {
  name: "opencode",
  repo: "anomalyco/opencode",
  branch: "dev",
  tier: "core",
  seed_sha: "1a5b380",
  sources_anchor: "opencode",
  memory_file: "watch/memory/opencode.md",
  subsystems: {
    session: ["packages/core/src/session/**"],
    tool: ["packages/core/src/tool/**"],
    permission: ["packages/core/src/permission.ts"],
    "ai-loop": ["packages/ai/src/**"],
  },
  watch_paths: [
    "packages/core/src/session/**",
    "packages/core/src/tool/**",
    "packages/core/src/permission.ts",
    "packages/ai/src/**",
  ],
  ignore_paths: ["**/*.test.ts", "**/tui/**"],
  keywords: ["compact", "cache", "permission", "sandbox", "subagent"],
};

test("glob matching handles **, *, ignore_paths precedence, and subsystem classification", () => {
  assert.equal(matchesAnyGlob("packages/core/src/session/compact.ts", REPO.watch_paths), true);
  assert.equal(matchesAnyGlob("packages/core/src/session/sub/deep.ts", REPO.watch_paths), true);
  assert.equal(matchesAnyGlob("packages/core/src/permission.ts", REPO.watch_paths), true);
  assert.equal(matchesAnyGlob("packages/tui/src/app.ts", REPO.watch_paths), false);

  assert.equal(isWatchedPath("packages/core/src/session/compact.test.ts", REPO), false);
  assert.equal(isWatchedPath("packages/core/src/session/compact.ts", REPO), true);

  assert.equal(classifySubsystem("packages/core/src/session/compact.ts", REPO), "session");
  assert.equal(classifySubsystem("packages/ai/src/loop.ts", REPO), "ai-loop");
});

test("filterCodeCompare keeps watched files, groups by subsystem, and drops ignored/unwatched", () => {
  const compare: GitHubCompareResult = {
    status: "ahead",
    ahead_by: 4,
    behind_by: 0,
    total_commits: 4,
    html_url: "https://github.com/anomalyco/opencode/compare/1a5b380...9999999",
    commits: [
      {
        sha: "abcdef1234567",
        commit: { message: "feat(session): tighten compaction threshold\n\ndetails", author: { date: "2026-11-30T10:00:00Z" } },
        html_url: "https://github.com/anomalyco/opencode/commit/abcdef1",
      },
    ],
    files: [
      { filename: "packages/tui/src/theme.ts", status: "modified", additions: 200, deletions: 50, changes: 250 },
      { filename: "packages/core/src/session/compact.test.ts", status: "modified", additions: 80, deletions: 10, changes: 90 },
      {
        filename: "packages/core/src/session/compact.ts",
        status: "modified",
        additions: 40,
        deletions: 12,
        changes: 52,
        patch: "@@ -1,3 +1,5 @@\n+const THRESHOLD = 0.12;",
      },
      {
        filename: "packages/core/src/permission.ts",
        status: "modified",
        additions: 10,
        deletions: 2,
        changes: 12,
      },
    ],
  };

  const signal = filterCodeCompare(compare, "1a5b380", "9999999", REPO, DEFAULTS);
  assert.ok(signal);
  assert.equal(signal.weight, 1.0);
  assert.equal(signal.compare_truncated, false);
  assert.equal(signal.watched_files.length, 2);
  assert.deepEqual(
    signal.subsystems.map((s) => s.name),
    ["session", "permission"],
  );
});

test("PRs and issues apply bot filtering, weights, and the strict issue dual-gate", () => {
  const since = "2026-11-25T00:00:00Z";
  const prs: GitHubPullRequest[] = [
    {
      number: 10,
      title: "chore(deps): bump vitest",
      body: "cache update",
      state: "closed",
      merged_at: "2026-11-29T00:00:00Z",
      updated_at: "2026-11-29T00:00:00Z",
      html_url: "https://example.com/pr/10",
      user: { login: "dependabot[bot]" },
      labels: [],
      comments: 0,
    },
    {
      number: 11,
      title: "RFC: permission rule precedence",
      body: "Changes how permission layers resolve conflicts.",
      state: "open",
      merged_at: null,
      updated_at: "2026-11-29T12:00:00Z",
      html_url: "https://example.com/pr/11",
      user: { login: "alice" },
      labels: [{ name: "rfc" }],
      comments: 6,
    },
    {
      number: 12,
      title: "fix: button padding in sidebar",
      body: "minor tweak",
      state: "open",
      merged_at: null,
      updated_at: "2026-11-29T12:00:00Z",
      html_url: "https://example.com/pr/12",
      user: { login: "bob" },
      labels: [],
      comments: 1,
    },
  ];

  const filteredPrs = filterPullRequests(prs, since, REPO, DEFAULTS);
  assert.equal(filteredPrs.length, 1);
  assert.equal(filteredPrs[0]?.number, 11);
  assert.equal(filteredPrs[0]?.weight, 0.4);

  const issues: GitHubIssue[] = [
    {
      number: 11,
      title: "RFC: permission rule precedence",
      body: "",
      state: "open",
      updated_at: "2026-11-29T12:00:00Z",
      html_url: "https://example.com/pr/11",
      user: { login: "alice" },
      labels: [{ name: "rfc" }],
      comments: 10,
      reactions: { total_count: 10 },
      pull_request: {},
    },
    {
      number: 20,
      title: "My cache feels slow on Windows",
      body: "help",
      state: "open",
      updated_at: "2026-11-29T12:00:00Z",
      html_url: "https://example.com/issues/20",
      user: { login: "user1" },
      labels: [],
      comments: 1,
      reactions: { total_count: 0 },
    },
    {
      number: 21,
      title: "Background compaction invalidates prompt cache on provider switch",
      body: "Repro steps...",
      state: "open",
      updated_at: "2026-11-29T12:00:00Z",
      html_url: "https://example.com/issues/21",
      user: { login: "user2" },
      labels: [],
      comments: 3,
      reactions: { total_count: 8 },
    },
  ];

  const filteredIssues = filterIssues(issues, since, REPO, DEFAULTS);
  assert.equal(filteredIssues.length, 1);
  assert.equal(filteredIssues[0]?.number, 21);
  assert.ok((filteredPrs[0]?.score ?? 0) > (filteredIssues[0]?.score ?? 0));
});

test("filterReleases respects cursor timestamp and drops drafts", () => {
  const releases: GitHubRelease[] = [
    { id: 1, tag_name: "v2.0.0", name: "v2.0.0", body: "big", draft: true, prerelease: false, published_at: "2026-11-30T00:00:00Z", html_url: "https://example.com/r/1" },
    { id: 2, tag_name: "v1.9.0", name: "v1.9.0", body: "new", draft: false, prerelease: false, published_at: "2026-11-30T00:00:00Z", html_url: "https://example.com/r/2" },
    { id: 3, tag_name: "v1.8.0", name: "v1.8.0", body: "old", draft: false, prerelease: false, published_at: "2026-11-20T00:00:00Z", html_url: "https://example.com/r/3" },
  ];
  const kept = filterReleases(releases, "2026-11-25T00:00:00Z");
  assert.equal(kept.length, 1);
  assert.equal(kept[0]?.tag_name, "v1.9.0");
});

test("parseGitNumstatLog maps commits to watched subsystems and handles rename syntax", () => {
  const raw = [
    "---WATCH-COMMIT---",
    "1111111111111\t2026-11-30T10:00:00Z\tfix(permission): preserve denial reasons",
    "12\t3\tpackages/core/src/permission.ts",
    "50\t20\tpackages/tui/src/ignored.ts",
    "---WATCH-COMMIT---",
    "2222222222222\t2026-11-30T11:00:00Z\trefactor(session): rename compactor",
    "5\t5\tpackages/core/src/session/{old.ts => compact.ts}",
    "10\t2\tpackages/core/src/session/compact.test.ts",
  ].join("\n");

  const commits = parseGitNumstatLog(raw, REPO);
  assert.equal(commits.length, 2);
  assert.equal(commits[0]?.files.length, 1);
  assert.equal(commits[0]?.files[0]?.subsystem, "permission");
  assert.equal(commits[1]?.files.length, 1);
  assert.equal(commits[1]?.files[0]?.filename, "packages/core/src/session/compact.ts");

  // Also supports fast tree-only --name-status output (including R100 renames)
  const nameStatusRaw = [
    "---WATCH-COMMIT---",
    "3333333333333\t2026-11-30T12:00:00Z\tfix(session): keep cache prewarms pinned",
    "M\tpackages/core/src/session/prewarm.ts",
    "R100\tpackages/core/src/session/old.ts\tpackages/core/src/session/new.ts",
    "M\tpackages/tui/src/ignored.ts",
  ].join("\n");
  const nsCommits = parseGitNumstatLog(nameStatusRaw, REPO);
  assert.equal(nsCommits.length, 1);
  assert.deepEqual(
    nsCommits[0]?.files.map((f) => f.filename),
    ["packages/core/src/session/prewarm.ts", "packages/core/src/session/new.ts"],
  );
});

test("extractSourcesSection pulls the matching ### heading from docs/sources.md", () => {
  const md = [
    "## Other",
    "### alpha",
    "Alpha notes.",
    "### opencode",
    "Read at `1a5b380`.",
    "- Background compaction.",
    "### zebra",
    "Zebra notes.",
  ].join("\n");
  const section = extractSourcesSection(md, "opencode");
  assert.match(section, /Read at `1a5b380`/);
  assert.doesNotMatch(section, /Zebra notes/);
});

test("end-to-end collect -> scripted fake triage -> Tier-2 dossier -> LLM-readable digest + JSON", async () => {
  const fakeGh: GitHubClient = {
    getHeadSha: () => "deadbeef1234567890",
    compare: () => ({
      status: "ahead",
      ahead_by: 2,
      behind_by: 0,
      total_commits: 2,
      html_url: "https://github.com/anomalyco/opencode/compare/1a5b380...deadbee",
      commits: [
        {
          sha: "deadbeef1234567890",
          commit: { message: "feat(ai): add structured loop stop hook", author: { date: "2026-11-30T15:00:00Z" } },
          html_url: "https://github.com/anomalyco/opencode/commit/deadbee",
        },
      ],
      files: [
        {
          filename: "packages/ai/src/loop.ts",
          status: "added",
          additions: 120,
          deletions: 0,
          changes: 120,
          patch: "@@ -0,0 +1,3 @@\n+export function runLoop() {}",
        },
      ],
    }),
    getCommitFiles: () => [
      {
        filename: "packages/ai/src/loop.ts",
        status: "added",
        additions: 120,
        deletions: 0,
        changes: 120,
        patch: "@@ -0,0 +1,3 @@\n+export function runLoop() {}",
      },
      {
        filename: "packages/tui/src/ignored.ts",
        status: "modified",
        additions: 5,
        deletions: 1,
        changes: 6,
        patch: "@@ -1 +1 @@\n+ignored",
      },
    ],
    listReleases: () => [],
    listPullRequests: () => [
      {
        number: 99,
        title: "feat(permission): preserve denial reason",
        body: "Keeps permission denial reasons for tool recovery.",
        state: "open",
        merged_at: null,
        updated_at: "2026-11-30T16:00:00Z",
        html_url: "https://github.com/anomalyco/opencode/pull/99",
        user: { login: "alice" },
        labels: [],
        comments: 2,
      },
    ],
    listPullRequestFiles: () => [
      { filename: "packages/core/src/permission.ts", status: "modified", additions: 20, deletions: 4, changes: 24 },
      { filename: "packages/tui/src/view.ts", status: "modified", additions: 5, deletions: 1, changes: 6 },
    ],
    listIssues: () => [],
  };

  const fakeMirror: GitMirrorClient = {
    getWatchedCommitLog: () => ({
      mirrorPath: "state/mirrors/opencode.git",
      commits: [
        {
          sha: "deadbee",
          date: "2026-11-30T15:00:00Z",
          subject: "feat(ai): add structured loop stop hook",
          files: [{ filename: "packages/ai/src/loop.ts", subsystem: "ai-loop", additions: 120, deletions: 0 }],
        },
      ],
    }),
    getCommitPatch: (_repo, sha) => `commit ${sha}\n+export function runLoop() {}`,
  };

  const now = new Date("2026-11-30T20:00:00Z");
  const signals = collectRepoSignals(fakeGh, REPO, undefined, DEFAULTS, now);
  assert.equal(signals.base_sha, "1a5b380");
  assert.equal(signals.head_sha, "deadbeef1234567890");
  assert.ok(signals.total_score > 0);

  const fakeModel = scripted([
    reply({
      text: JSON.stringify({
        summary: "opencode added a new packages/ai/src/loop.ts harness loop.",
        items: [
          {
            id: "code:packages/ai/src/loop.ts",
            kind: "code",
            verdict: "new-idea",
            title: "New AI loop module",
            reason: "Extracts a standalone loop package with stop hooks.",
            related_claim: "opencode loop entry in docs/sources.md#opencode",
            pattern_tag: "extracted-ai-loop",
            suggested_action: "Run ingest-source on packages/ai/src/loop.ts",
          },
        ],
      }),
    }),
  ]);

  const triage = await triageRepoSignals({
    model: fakeModel,
    signals,
    baselineContext: "### opencode\nRead at 1a5b380.",
    defaults: DEFAULTS,
  });

  const { tier, reasons } = determineEscalationTier(signals, triage, DEFAULTS);
  assert.equal(tier, 2); // triggered by actionable triage verdict

  const dossier = buildTier2Dossier({
    signals,
    triggers: reasons,
    gh: fakeGh,
    gitMirror: fakeMirror,
    defaults: DEFAULTS,
  });
  assert.equal(dossier.untruncated_commits.length, 1);
  assert.equal(dossier.enriched_prs.length, 1);
  assert.equal(dossier.enriched_prs[0]?.watched_files.length, 1);

  const dossierMd = renderDossierMarkdown(dossier);
  assert.match(dossierMd, /kind: tier2-dossier/);
  assert.match(dossierMd, /## Agent Handoff Prompt/);

  const digestObj = {
    signals,
    escalation_tier: tier,
    escalation_reasons: reasons,
    triage,
    dossier_path: "scratch/dossiers/opencode-1a5b380..deadbee.md",
    dossier_json_path: "scratch/dossiers/opencode-1a5b380..deadbee.json",
  };
  const md = renderDigest([digestObj], { generatedAt: now.toISOString(), advanced: false });
  assert.match(md, /kind: repo-watch-digest/);
  assert.match(md, /escalation_tier: 2/);
  assert.match(md, /pattern="extracted-ai-loop"/);

  const json = buildDigestJson([digestObj], { generatedAt: now.toISOString(), advanced: false });
  assert.equal(json.kind, "repo-watch-digest");

  const next = nextCursorFromSignals(signals);
  assert.equal(next.last_commit_sha, "deadbeef1234567890");

  // Verify buildTriageUserPrompt includes untruncated dossier commits & PR watched counts
  // and scopes settledIds strictly to IDs present in the current diff
  const enrichedPrompt = buildTriageUserPrompt(
    signals,
    "",
    DEFAULTS,
    dossier,
    new Set(["commit:deadbee", "commit:ancient999"]),
  );
  assert.match(enrichedPrompt, /\[commit:deadbee\]/);
  assert.match(enrichedPrompt, /watched_files=1\/2/);
  assert.match(enrichedPrompt, /Already Settled Finding IDs in This Range/);
  assert.match(enrichedPrompt, /commit:deadbee/);
  assert.doesNotMatch(enrichedPrompt, /commit:ancient999/);

  // Verify Handoff Packet prefers zero-blob gh.getCommitFiles and filters unwatched files out
  let mirrorPatchCalled = false;
  const trackingMirror: GitMirrorClient = {
    ...fakeMirror,
    getCommitPatch: (...args) => {
      mirrorPatchCalled = true;
      return fakeMirror.getCommitPatch(...args);
    },
  };
  const packet = buildHandoffPacket({
    signals,
    triage: {
      ...triage,
      items: [
        {
          ...triage.items[0]!,
          id: "commit:deadbee",
        },
      ],
    },
    dossier,
    dossierPath: "scratch/dossiers/opencode-1a5b380..deadbee.md",
    gh: fakeGh,
    gitMirror: trackingMirror,
  });
  assert.ok(packet);
  assert.equal(mirrorPatchCalled, false);
  assert.equal(packet.findings.length, 1);
  assert.match(packet.findings[0]?.patch ?? "", /export function runLoop/);
  assert.doesNotMatch(packet.findings[0]?.patch ?? "", /ignored/);
  assert.equal(packet.findings[0]?.integration_target.lesson_or_template, "templates/tool-loop");

  // Verify formatFilePatchesBudgeted clips cleanly on line boundaries
  const bigPatch = Array.from({ length: 100 }, (_, i) => `+const line_${i} = ${i};`).join("\n");
  const clipped = formatFilePatchesBudgeted(
    [{ filename: "packages/ai/src/loop.ts", additions: 100, deletions: 0, patch: bigPatch }],
    1500,
  );
  assert.match(clipped, /\[patch truncated on line boundary\]$/);

  const handoffMd = renderHandoffMarkdown(packet);
  assert.match(handoffMd, /kind: agent-handoff-packet/);
  assert.match(handoffMd, /## Harness Lab Guardrails/);
  assert.match(handoffMd, /## Execution Tracks/);
  assert.match(handoffMd, /Inline patch for commit:deadbee/);

  assert.equal(
    inferIntegrationTarget({ id: "commit:1", title: "keep agent children quiet", patternTag: "subagent-compaction-isolation", subsystems: ["session"] }).lesson_or_template,
    "lessons/09-composition",
  );
  assert.equal(
    inferIntegrationTarget({ id: "commit:2", title: "preserve permission denial reasons", subsystems: ["permission"] }).lesson_or_template,
    "lessons/06-control",
  );
  // Shell output truncation routes to 04-tool-design even if a broader subsystem name mentions worktree
  assert.equal(
    inferIntegrationTarget({
      id: "commit:5b287da",
      title: "fix(core): keep the start and end of long shell output",
      patternTag: "tool-output-file-spill",
      subsystems: ["mcp-shell-worktree"],
      touchedFiles: ["packages/core/src/shell/capture.ts"],
    }).lesson_or_template,
    "lessons/04-tool-design",
  );
});

test("decisions ledger suppresses settled IDs, keeps deferred active, and updates memory Evolution Log", () => {
  const dir = mkdtempSync(join(tmpdir(), "watch-decisions-"));
  try {
    const ledger = join(dir, "decisions.jsonl");
    appendDecision(ledger, { date: "2026-12-01", repo: "anomalyco/opencode", name: "opencode", id: "commit:1", outcome: "integrated", note: "done" });
    appendDecision(ledger, { date: "2026-12-01", repo: "anomalyco/opencode", name: "opencode", id: "commit:2", outcome: "deferred", note: "later" });
    appendDecision(ledger, { date: "2026-12-01", repo: "anomalyco/opencode", name: "opencode", id: "commit:3", outcome: "noise", note: "rename" });
    // Later re-deferring or settling overrides earlier entry
    appendDecision(ledger, { date: "2026-12-02", repo: "anomalyco/opencode", name: "opencode", id: "commit:2", outcome: "experimented", note: "tested" });

    const settled = loadSettledIds(ledger, "anomalyco/opencode");
    assert.equal(settled.has("commit:1"), true);
    assert.equal(settled.has("commit:2"), true);
    assert.equal(settled.has("commit:3"), true);

    const mem = join(dir, "opencode.md");
    writeFileSync(mem, "# Repo Memory\n\n## Evolution Log\n- **2026-11-28**: initial\n\n## Open Questions\n- Q1\n", "utf8");
    assert.equal(appendMemoryEvolutionLine(mem, "**2026-12-01 (`commit:1`)**: integrated"), true);
    const updated = readFileSync(mem, "utf8");
    assert.match(updated, /- \*\*2026-11-28\*\*: initial\n- \*\*2026-12-01 \(`commit:1`\)\*\*: integrated\n\n## Open Questions/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("gradeTriage scores recall, false positives, and ID grounding against rubric", () => {
  const rubric = {
    min_recall: 0.75,
    max_false_positives: 0,
    must_flag: ["commit:a", "commit:b", "commit:c", "commit:d"],
    must_skip: ["commit:noise"],
  };
  const valid = new Set(["commit:a", "commit:b", "commit:c", "commit:d", "commit:noise"]);

  const good = gradeTriage(
    {
      summary: "ok",
      items: [
        { id: "commit:a", kind: "code", verdict: "revisit", title: "a", reason: "a" },
        { id: "commit:b", kind: "code", verdict: "revisit", title: "b", reason: "b" },
        { id: "commit:c", kind: "code", verdict: "new-idea", title: "c", reason: "c" },
        { id: "commit:noise", kind: "code", verdict: "skip", title: "n", reason: "skip" },
      ],
      input_tokens: 0,
      output_tokens: 0,
      cost_usd: 0,
    },
    rubric,
    valid,
  );
  assert.equal(good.passed, true);
  assert.equal(good.recall, 0.75);
  assert.equal(good.false_positives.length, 0);

  const badFp = gradeTriage(
    {
      summary: "fp",
      items: [
        { id: "commit:a", kind: "code", verdict: "revisit", title: "a", reason: "a" },
        { id: "commit:b", kind: "code", verdict: "revisit", title: "b", reason: "b" },
        { id: "commit:c", kind: "code", verdict: "revisit", title: "c", reason: "c" },
        { id: "commit:noise", kind: "code", verdict: "revisit", title: "n", reason: "oops" },
      ],
      input_tokens: 0,
      output_tokens: 0,
      cost_usd: 0,
    },
    rubric,
    valid,
  );
  assert.equal(badFp.passed, false);
  assert.deepEqual(badFp.false_positives, ["commit:noise"]);
});

test("summarizePatternsIndex compresses patterns.md into slug + mechanism bullets", () => {
  const md = [
    "# Patterns",
    "### `background-pre-compaction`",
    "- **Mechanism:** Summarize in the background before window fills.",
    "- **Seen in:** opencode, codex.",
    "### `tool-output-file-spill`",
    "- **Mechanism:** Spill large outputs to disk and return path.",
  ].join("\n");
  const idx = summarizePatternsIndex(md);
  assert.match(idx, /- `background-pre-compaction`: Summarize in the background before window fills\./);
  assert.match(idx, /- `tool-output-file-spill`: Spill large outputs to disk and return path\./);
  assert.doesNotMatch(idx, /Seen in:/);
});

test("filterCodeCompare emits drift_warning when >=50 commits match 0 watched files", () => {
  const compare: GitHubCompareResult = {
    status: "ahead",
    ahead_by: 60,
    behind_by: 0,
    total_commits: 60,
    html_url: "https://example.com/compare",
    commits: [],
    files: [
      { filename: "packages/new-runtime/loop.ts", status: "added", additions: 100, deletions: 0, changes: 100 },
      { filename: "packages/new-runtime/tools.ts", status: "added", additions: 80, deletions: 0, changes: 80 },
    ],
  };
  const signal = filterCodeCompare(compare, "aaaaaaa", "bbbbbbb", REPO, DEFAULTS);
  assert.ok(signal);
  assert.equal(signal.watched_files.length, 0);
  assert.match(signal.drift_warning ?? "", /0 watched files matched across 60 commits/);
  assert.match(signal.drift_warning ?? "", /packages\/new-runtime \(2f\)/);
});

test("meta.ts loads newest packet per repo, extracts triggers/orphans, and synthesizes Top-3 Track B picks", async () => {
  const dir = mkdtempSync(join(tmpdir(), "watch-meta-"));
  try {
    const packetOld = {
      kind: "agent-handoff-packet",
      repo: "anomalyco/opencode",
      name: "opencode",
      branch: "dev",
      base_sha: "1111111",
      head_sha: "2222222",
      generated_at: "2026-11-30T10:00:00.000Z",
      triage_summary: "old",
      findings: [],
    };
    const packetNew: import("./types.ts").AgentHandoffPacket = {
      kind: "agent-handoff-packet",
      repo: "anomalyco/opencode",
      name: "opencode",
      branch: "dev",
      base_sha: "1111111",
      head_sha: "3333333",
      generated_at: "2026-12-01T10:00:00.000Z",
      triage_summary: "opencode added mcp reconnect",
      findings: [
        {
          id: "commit:5ad8bac",
          kind: "code",
          verdict: "new-idea",
          title: "Keep MCP tools on drop",
          reason: "Reconnection resilience",
          pattern_tag: "mcp-tool-persistence-reconnect",
          subsystems: ["mcp"],
          touched_files: ["packages/core/src/mcp/resilience.ts"],
          integration_target: {
            lesson_or_template: "lessons/04-tool-design",
            fork_command: "npm run new -- mcp-resilience --from 04",
            test_guidance: "Test reconnect",
          },
        },
      ],
    };
    const packet2: import("./types.ts").AgentHandoffPacket = {
      kind: "agent-handoff-packet",
      repo: "openai/codex",
      name: "codex",
      branch: "main",
      base_sha: "aaaaaaa",
      head_sha: "bbbbbbb",
      generated_at: "2026-12-01T10:00:00.000Z",
      triage_summary: "codex updated compaction",
      findings: [
        {
          id: "pr:#65025",
          kind: "pr",
          verdict: "revisit",
          title: "V3 worker self-stop",
          reason: "Changes subagent termination",
          pattern_tag: "subagent-compaction-isolation",
          subsystems: ["session-loop"],
          touched_files: ["codex-rs/core/src/session/turn.rs"],
          integration_target: {
            lesson_or_template: "lessons/09-composition",
            fork_command: "npm run new -- v3-self-stop --from 09",
            test_guidance: "Test worker stop",
          },
        },
      ],
    };

    writeFileSync(join(dir, "opencode-old.json"), JSON.stringify(packetOld), "utf8");
    writeFileSync(join(dir, "opencode-new.json"), JSON.stringify(packetNew), "utf8");
    writeFileSync(join(dir, "codex.json"), JSON.stringify(packet2), "utf8");

    const packets = loadLatestHandoffPackets(dir);
    assert.equal(packets.length, 2);
    assert.equal(packets.find((p) => p.name === "opencode")?.head_sha, "3333333");

    const known = extractKnownPatternSlugs("### `subagent-compaction-isolation`\n### `background-pre-compaction`");
    const telemetry = analyzeCrossRepoTelemetry(packets, known);
    assert.equal(telemetry.total_findings, 2);
    assert.deepEqual(telemetry.known_pattern_hits.map((p) => p.slug), ["subagent-compaction-isolation"]);
    assert.deepEqual(telemetry.orphan_pattern_tags.map((p) => p.slug), ["mcp-tool-persistence-reconnect"]);

    // Verify theme pre-clustering catches untagged cross-repo convergences
    const untaggedPackets: import("./types.ts").AgentHandoffPacket[] = [
      {
        ...packetNew,
        findings: [
          {
            ...packetNew.findings[0]!,
            title: "Keep MCP tools across reconnect",
            reason: "Handles dropped MCP connection.",
          },
        ],
      },
      {
        ...packet2,
        findings: [
          {
            ...packet2.findings[0]!,
            id: "pr:#30572",
            title: "Bound MCP resource pagination",
            reason: "Stops cyclic MCP cursor loops.",
          },
        ],
      },
    ];
    delete untaggedPackets[0]!.findings[0]!.pattern_tag;
    delete untaggedPackets[1]!.findings[0]!.pattern_tag;
    const clusters = clusterFindingsByTheme(untaggedPackets);
    assert.ok(clusters.some((c) => c.theme === "mcp-resilience-and-discovery" && c.repos.length === 2));
    assert.ok(VALID_INTEGRATION_TARGETS.includes("lessons/09-composition"));

    const triggers = extractRevisitWhenTriggers(
      "| One bash tool is enough | [pi](#pi) | measured | 04 | **partly** *Revisit when* a stronger model runs 04c. |",
    );
    assert.equal(triggers.length, 1);
    assert.match(triggers[0]!, /\[04\] One bash tool is enough -> Revisit when: a stronger model runs 04c\./);

    const sixColTriggers = extractRevisitWhenTriggers(
      "| `sc-001` | One bash tool is enough | [pi](#pi) | measured | 04 | **partly** *Revisit when* a stronger model runs 04c. |",
    );
    assert.equal(sixColTriggers.length, 1);
    assert.match(sixColTriggers[0]!, /\[04\] One bash tool is enough -> Revisit when: a stronger model runs 04c\./);

    const jsonlTriggers = extractRevisitWhenTriggersFromJsonl(
      JSON.stringify({
        kind: "claim",
        id: "sc-001",
        claim: "One bash tool is enough",
        from: "[pi](#pi)",
        evidence: "measured",
        where_to_test: "04",
        status: "**partly** *Revisit when*: a stronger model runs 04c.",
      }),
    );
    assert.equal(jsonlTriggers.length, 1);
    assert.match(jsonlTriggers[0]!, /\[sc-001 \| 04\] One bash tool is enough -> Revisit when: a stronger model runs 04c/);

    const fakeModel = scripted([
      reply({
        text: JSON.stringify({
          executive_summary: "Two repos shifted MCP and subagent stop controls.",
          convergences: [
            {
              theme: "Worker stop & resilience",
              repos: ["codex", "opencode"],
              evidence_ids: ["codex:pr:#65025", "opencode:commit:5ad8bac"],
              synthesis: "Both tighten worker/connection lifecycle boundaries.",
              contrasting_tradeoff: "Self-stop vs. reconnect persistence.",
            },
          ],
          top_track_b_candidates: [
            {
              rank: 1,
              repo: "codex",
              id: "pr:#65025",
              title: "V3 worker self-stop",
              promotion_reason: "Directly tests subagent completion control.",
              minimal_trap_hypothesis: "Compare explicit self-stop vs. follow-up turn.",
              lesson_or_template: "lessons/09-composition",
              fork_command: "npm run new -- v3-self-stop --from 09",
            },
          ],
          proposed_patterns: [
            {
              slug: "mcp-tool-persistence-reconnect",
              mechanism: "Keep MCP catalog tools across transient disconnects.",
              repos: ["opencode"],
              evidence_ids: ["opencode:commit:5ad8bac"],
              contrasting_options: "Drop tools on disconnect vs. lazy reconnect.",
            },
          ],
          track_a_batch: [{ repo: "opencode", id: "commit:5ad8bac", note: "Log MCP resilience note." }],
        }),
      }),
    ]);

    const synthesis = await synthesizeCrossRepoMeta({
      model: fakeModel,
      packets,
      telemetry,
      patternsIndex: "- `subagent-compaction-isolation`: isolate child runs",
      revisitTriggers: triggers,
    });
    assert.equal(synthesis.top_track_b_candidates.length, 1);

    const md = renderMetaMarkdown({
      kind: "cross-repo-meta",
      generated_at: "2026-12-01T12:00:00.000Z",
      telemetry,
      synthesis,
    });
    assert.match(md, /kind: cross-repo-meta/);
    assert.match(md, /model: claude-haiku-5-5/);
    assert.match(md, /## Top-3 Track B Lab Candidates/);
    assert.match(md, /\*\*orphan\*\* `mcp-tool-persistence-reconnect`/);

    const synthesis2 = await synthesizeCrossRepoMeta({
      model: scripted([
        reply({
          text: JSON.stringify({
            executive_summary: "ok",
            convergences: [],
            top_track_b_candidates: [],
            proposed_patterns: [],
            track_a_batch: [],
          }),
        }),
      ]),
      modelName: "claude-opus-5-5",
      packets,
      telemetry,
      patternsIndex: "",
      revisitTriggers: [],
    });
    assert.equal(synthesis2.model_used, "claude-opus-5-5");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("triageRepoSignals fails cleanly when response stops at max_tokens", async () => {
  const fakeModel = scripted([
    reply({
      text: '{"summary":"cut off',
      stop: "max_tokens",
    }),
  ]);
  await assert.rejects(
    () =>
      triageRepoSignals({
        model: fakeModel,
        signals: {
          repo: REPO,
          base_sha: "1a5b380",
          head_sha: "deadbee",
          checked_at: "2026-11-30T20:00:00Z",
          total_score: 10,
          code: null,
          releases: [],
          prs: [],
          issues: [],
        },
        baselineContext: "",
        defaults: DEFAULTS,
      }),
    /truncated at max_tokens/,
  );
});

test("parseCurlResponse extracts body and numeric HTTP status", () => {
  const ok = parseCurlResponse('{"sha":"abc123"}\n__WATCH_HTTP_STATUS__:200');
  assert.equal(ok.status, 200);
  assert.equal(ok.body, '{"sha":"abc123"}');

  const notFound = parseCurlResponse('{"message":"Not Found"}\n__WATCH_HTTP_STATUS__:404');
  assert.equal(notFound.status, 404);
  assert.throws(() => parseCurlResponse("no marker"), /missing HTTP status marker/);
});

test("extractJsonObject unwraps fenced or prose-wrapped JSON for local Ollama models", () => {
  assert.equal(extractJsonObject('{"summary":"ok","items":[]}'), '{"summary":"ok","items":[]}');
  assert.equal(
    extractJsonObject('Here is the JSON:\n```json\n{"summary":"ok","items":[]}\n```\nDone.'),
    '{"summary":"ok","items":[]}',
  );
  assert.equal(extractJsonObject('Prefix {"summary":"ok","items":[]} suffix'), '{"summary":"ok","items":[]}');
});
