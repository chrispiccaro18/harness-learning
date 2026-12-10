import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const SCRIPT = fileURLToPath(new URL("./spain-state-backup.sh", import.meta.url));

describe("spain-state-backup.sh", () => {
  it("mirrors operational state dirs, excludes secrets/SSH keys, and writes .last-success", () => {
    const tmp = mkdtempSync(join(tmpdir(), "spain-backup-"));
    try {
      const srcChorizo = join(tmp, "src", "chorizo");
      const srcObs = join(tmp, "src", "observatory");
      const srcTraces = join(tmp, "src", "traces");
      const srcAgents = join(tmp, "src", "agents");
      const srcRepoState = join(tmp, "src", "repo-state");
      const archiveRoot = join(tmp, "archive");
      const backupRoot = join(archiveRoot, "backups");

      mkdirSync(join(srcChorizo, ".ssh"), { recursive: true });
      mkdirSync(join(srcChorizo, "jobs", "q-021"), { recursive: true });
      mkdirSync(join(srcObs, "state"), { recursive: true });
      mkdirSync(join(srcTraces, "q-021"), { recursive: true });
      mkdirSync(srcAgents, { recursive: true });
      mkdirSync(srcRepoState, { recursive: true });

      writeFileSync(join(srcChorizo, "jobs", "q-021", "status.json"), '{"state":"done"}\n');
      writeFileSync(join(srcChorizo, ".ssh", "id_ed25519"), "PRIVATE_SSH_KEY_SECRET\n");
      writeFileSync(join(srcChorizo, ".env"), "ANTHROPIC_API_KEY=sk-ant-secret\n");
      writeFileSync(join(srcObs, "state", "drift-baseline.json"), '{"sdk_version":"1.13.0"}\n');
      writeFileSync(join(srcTraces, "q-021", "t1.jsonl"), '{"ts":"2026-12-10"}\n');
      writeFileSync(join(srcAgents, "config.json"), '{"ok":true}\n');
      writeFileSync(join(srcRepoState, "episodes.jsonl"), '{"trace_id":"t-1"}\n');

      execFileSync("bash", [SCRIPT], {
        env: {
          ...process.env,
          SPAIN_ARCHIVE_MOUNT: archiveRoot,
          SPAIN_BACKUP_ROOT: backupRoot,
          SPAIN_BACKUP_REQUIRE_MOUNT: "0",
          SPAIN_SRC_CHORIZO: srcChorizo,
          SPAIN_SRC_OBSERVATORY: srcObs,
          SPAIN_SRC_TRACES: srcTraces,
          SPAIN_SRC_AGENTS: srcAgents,
          SPAIN_SRC_REPO_STATE: srcRepoState,
        },
        encoding: "utf8",
      });

      assert.ok(existsSync(join(backupRoot, "chorizo", "jobs", "q-021", "status.json")));
      assert.ok(existsSync(join(backupRoot, "observatory", "state", "drift-baseline.json")));
      assert.ok(existsSync(join(backupRoot, "traces", "q-021", "t1.jsonl")));
      assert.ok(existsSync(join(backupRoot, "agents", "config.json")));
      assert.ok(existsSync(join(backupRoot, "repo-state", "episodes.jsonl")));

      // Private SSH keys and .env secrets must NEVER be copied into backups
      assert.equal(existsSync(join(backupRoot, "chorizo", ".ssh", "id_ed25519")), false);
      assert.equal(existsSync(join(backupRoot, "chorizo", ".env")), false);

      // Atomic ISO-8601 UTC .last-success stamp written
      const stamp = readFileSync(join(backupRoot, ".last-success"), "utf8").trim();
      assert.match(stamp, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
