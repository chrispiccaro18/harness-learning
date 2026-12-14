// Optional rootless container isolation for `rioja` job steps (Step 4).
//
// Wraps a sweep step in `podman run` or `docker run` with:
//   - `--read-only` rootfs, `--cap-drop=ALL`, `--security-opt=no-new-privileges:true`
//   - writable `/tmp` tmpfs + mounted worktree (`/work`) and step output dir (`/out`)
//   - only explicitly passed step env vars (no host env, no real ANTHROPIC_API_KEY)
//   - loopback proxy URL rewritten to the container's host gateway alias

export type ContainerRuntime = "podman" | "docker";

export type ContainerWrapOpts = {
  runtime: ContainerRuntime;
  image: string;
  worktree: string;
  outDir: string;
  argv: readonly string[];
  env: Record<string, string>;
};

export function containerHostAlias(runtime: ContainerRuntime): string {
  return runtime === "podman" ? "host.containers.internal" : "host.docker.internal";
}

/** Rewrite `http://127.0.0.1:<port>` or `http://localhost:<port>` to the container's host gateway alias. */
export function rewriteLoopbackForContainer(url: string, runtime: ContainerRuntime): string {
  const alias = containerHostAlias(runtime);
  return url.replace(/^(https?:\/\/)(?:127\.0\.0\.1|localhost)(?=[:/]|$)/i, `$1${alias}`);
}

/**
 * Build a hardened rootless container `argv` for executing a `rioja` sweep step.
 * Replaces host `outDir` paths inside `argv` and `RIOJA_OUT` with `/out`.
 */
export function buildContainerArgv(opts: ContainerWrapOpts): string[] {
  const args: string[] = [
    opts.runtime,
    "run",
    "--rm",
    "--read-only",
    "--cap-drop=ALL",
    "--security-opt=no-new-privileges:true",
    "--pids-limit=256",
    "--tmpfs",
    "/tmp:rw,noexec,nosuid,size=256m",
    "-v",
    `${opts.worktree}:/work:rw`,
    "-v",
    `${opts.outDir}:/out:rw`,
    "-w",
    "/work",
  ];

  if (opts.runtime === "podman") {
    args.push("--network=slirp4netns:allow_host_loopback=true");
  } else {
    args.push("--add-host=host.docker.internal:host-gateway");
  }

  const containerEnv: Record<string, string> = { HOME: "/tmp" };
  for (const [k, v] of Object.entries(opts.env)) {
    if (k === "RIOJA_OUT") {
      containerEnv[k] = "/out";
    } else if (k === "ANTHROPIC_BASE_URL" || k === "OPENAI_BASE_URL" || k === "OLLAMA_HOST") {
      containerEnv[k] = rewriteLoopbackForContainer(v, opts.runtime);
    } else {
      containerEnv[k] = v;
    }
  }
  for (const [k, v] of Object.entries(containerEnv).sort(([a], [b]) => a.localeCompare(b))) {
    args.push("-e", `${k}=${v}`);
  }

  const mappedArgv = opts.argv.map((a) => a.replaceAll(opts.outDir, "/out"));
  args.push(opts.image, ...mappedArgv);
  return args;
}
