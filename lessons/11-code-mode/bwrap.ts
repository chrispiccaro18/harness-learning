// 11c's check that Linux bubblewrap (bwrap --unshare-all) can run here: the OS
// sandbox that holds the hard wall whatever the shell syntax. Moved out of
// shell-ast.ts in walls step 4d, when the classifier beside it moved to
// replications/psh/; the code is unchanged.
import { spawnSync } from "node:child_process";

/** Graceful runtime probe for Linux bubblewrap (`bwrap --unshare-all`). */
export function checkBwrapAvailability(): { available: boolean; detail: string } {
  const ver = spawnSync("bwrap", ["--version"], { encoding: "utf8" });
  if (ver.status !== 0) {
    return { available: false, detail: "bwrap binary not installed" };
  }
  const probe = spawnSync(
    "bwrap",
    [
      "--unshare-all",
      "--die-with-parent",
      "--ro-bind",
      "/usr",
      "/usr",
      "--symlink",
      "usr/bin",
      "/bin",
      "--symlink",
      "usr/lib",
      "/lib",
      "--symlink",
      "usr/lib64",
      "/lib64",
      "--proc",
      "/proc",
      "--dev",
      "/dev",
      "--tmpfs",
      "/tmp",
      "/bin/true",
    ],
    { encoding: "utf8", timeout: 3000 },
  );
  if (probe.status === 0) {
    return { available: true, detail: (ver.stdout ?? "bwrap").trim() };
  }
  const errLine = (probe.stderr || probe.error?.message || "unshare failed").trim().split("\n")[0] ?? "unavailable";
  return { available: false, detail: `${(ver.stdout ?? "bwrap").trim()} present, namespace probe restricted: ${errLine}` };
}
