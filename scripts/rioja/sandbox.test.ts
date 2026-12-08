import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { buildContainerArgv, rewriteLoopbackForContainer } from "./sandbox.ts";

describe("rioja rootless container sandbox builder", () => {
  it("rewrites loopback proxy URLs to the container host gateway alias", () => {
    assert.equal(rewriteLoopbackForContainer("http://127.0.0.1:43210", "podman"), "http://host.containers.internal:43210");
    assert.equal(rewriteLoopbackForContainer("http://localhost:43210", "docker"), "http://host.docker.internal:43210");
    assert.equal(rewriteLoopbackForContainer("http://100.64.92.4:11434", "podman"), "http://100.64.92.4:11434");
  });

  it("builds a read-only, cap-dropped podman command mapping outDir and proxy URL without host secrets", () => {
    const argv = buildContainerArgv({
      runtime: "podman",
      image: "node:26-slim",
      worktree: "/srv/chorizo/jobs/q-011/attempt-1/worktree-france",
      outDir: "/srv/chorizo/jobs/q-011/attempt-1/france",
      argv: ["./run", "field/customer-ops/compare-mixed-models.ts", "--log", "/srv/chorizo/jobs/q-011/attempt-1/france/france.log"],
      env: {
        ANTHROPIC_BASE_URL: "http://127.0.0.1:41234",
        ANTHROPIC_API_KEY: "rioja-proxy-placeholder",
        OLLAMA_HOST: "http://100.64.92.4:11434",
        RIOJA_OUT: "/srv/chorizo/jobs/q-011/attempt-1/france",
      },
    });

    assert.equal(argv[0], "podman");
    assert.ok(argv.includes("--read-only"));
    assert.ok(argv.includes("--cap-drop=ALL"));
    assert.ok(argv.includes("--security-opt=no-new-privileges:true"));
    assert.ok(argv.includes("--network=slirp4netns:allow_host_loopback=true"));
    assert.ok(argv.includes("ANTHROPIC_BASE_URL=http://host.containers.internal:41234"));
    assert.ok(argv.includes("ANTHROPIC_API_KEY=rioja-proxy-placeholder"));
    assert.ok(argv.includes("RIOJA_OUT=/out"));
    assert.equal(argv.at(-1), "/out/france.log");
  });
});
