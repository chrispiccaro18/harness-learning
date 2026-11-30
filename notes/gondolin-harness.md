# Inside `earendil-works/gondolin`: Local Micro-VM Agent Sandbox

*Read first-hand on 2026-11-30 from [`earendil-works/gondolin`](https://github.com/earendil-works/gondolin) at commit `b941ae92d` (2026-11-27, v0.14.0 — adds the Firecracker / AWS Nitro Sandboxes backend).*

---

## Tradeoffs Summary (Through the Lens of Harness Lab)

| Design Choice | What It Buys | What It Costs / Open Tension | Related Lesson |
|---|---|---|---|
| **Hardware VM (`libkrun` / `qemu` / `firecracker`) + static Rust daemon (`gondolind`)** instead of host-kernel namespaces (`bwrap`) | Real guest kernel boundary (no shared host kernel attack surface); runs on macOS Apple silicon (HVF), Linux KVM, or non-metal EC2 via AWS Nitro Sandboxes; remote daemon over SSH (`pi-env`) keeps secrets/controller local. | ~0.9–1.3s cold boot (`boot.create-to-first-exec` median 907 ms on M5 Max QEMU; ~1.05s on EC2 Nitro) vs. `06e`'s ~10 ms `bwrap`; requires Alpine guest image builds, root daemon for Firecracker (`netns` + `tap` + `jailer`), and has no Windows host support. | `06e` (sandbox walls vs. startup cost) |
| **Userspace TCP/IP (`smoltcp`) + HTTP/TLS MITM + secret placeholder substitution** instead of raw NAT or no-network sandbox | Lets agents call real external APIs while keeping real API keys out of guest memory/env/disk, blocking RFC1918/metadata/NAT64/6to4/Teredo/DNS-rebinding, and enforcing per-host secret scopes even across redirects. | HTTP/1.1 only (no HTTP/2, HTTP/3, QUIC, WebRTC); guest must trust injected MITM CA (`/etc/gondolin/mitm/ca.crt`); `allowedHosts` defaults to `["*"]` (open public egress unless pinned); WebSockets become opaque tunnels post-`101`; an allowed host that echoes headers or accepts arbitrary uploads still leaks secrets/data. | `06e` (network=none), `06g` (lethal trifecta — attenuating exfiltration & credential legs) |
| **3-tier HTTP policy engine (Tier 1 declarative Rust → Tier 2 embedded `djs` JS → Tier 3 Node callbacks)** | Zero host-JS round trips for allowlists/secrets (0.95 ms HTTP / 4.08 ms HTTPS median); sandboxed, snapshot-reset, fuel/memory/timeout-capped Tier-2 JS policies that work on static CLI and remote daemons; full Node I/O when needed. | Three execution semantics to reason about; spreading `createHttpHooks().httpHooks` silently strips `Symbol.for("gondolin.http.nativePolicy")` and downgrades every request to Tier-3 Node callbacks; hooks see real secrets after substitution/redirects (logging hazard). | `06a` (before-hooks), `06g` (code checks vs. latency/complexity) |
| **Programmable host-mediated VFS (`HostProvider` + `Readonly`/`Shadow`/`Object` + `vfs.hooks`) over virtio-fs or FUSE-RPC** | Guest never gets arbitrary host FS access; `openat2(RESOLVE_BENEATH)` + setuid/setgid stripping stops symlink/set-id escapes; `ShadowProvider` hides `.env` or redirects `node_modules` writes to tmpfs; `ObjectProvider` exposes APIs/DBs as POSIX files. | Big perf cliff between fast path and JS path: virtio-fs `realfs` reads hit **3,563 MB/s** vs. **12.5–49 MB/s** over `sandboxfs` FUSE-RPC (only transport on Firecracker/Nitro & stock macOS QEMU); custom JS providers or `vfs.hooks.before` add a daemon↔Node round trip per op; `vfs.hooks` does not intercept `symlink`/`readlink`/`access`/`utimes`/`realpath`. | `06e` (bind mounts & diff), `06a` (gating FS mutations) |
| **Disk-only qcow2 checkpoints (`vm.checkpoint()` / `resume()`) instead of full VM RAM+process snapshots** | Cheap copy-on-write branching for reusable toolchains/environments across `qemu` and `krun` without `qemu-img` (`gondolin-qcow2` validates backing chains against external-data-file escapes). | No live process/RAM save-restore (`docs/limitations.md:6-18`); checkpointing stops/consumes the VM; tmpfs paths (`/tmp`, `/root`) and VFS mounts are excluded; unsupported on Firecracker. | `06d` (crash/restart state boundaries), `07` (clean fixture reset across eval runs) |
| **Per-exec credit-based flow control + `AbortSignal` process-group kill, without complete guest DoS governance** | Bounded host/guest buffers (4 MiB frame, 256 KiB output window, 4 MiB stdin queue, 64 MiB HTTP body cap) and clean process-group signaling (`exec_signal`) prevent host OOM from noisy commands. | Unlike `06e`'s `systemd-run` (`TasksMax=64`, `MemoryMax=512M`, `MemorySwapMax=0`, 10s default timeout), Gondolin has **no default per-exec timeout** and only jails/cgroups the Firecracker VMM (not `qemu`/`krun` beyond VM RAM/vCPU); `docs/security.md:39-41` explicitly lists DoS as a non-goal. | `06d` (stops/budgets), `06e` (cgroups & probes) |

---

## 1. Architecture & VM Isolation

Gondolin splits cleanly into three runtime layers (`docs/architecture.md:6-15`, `native/DESIGN.md:20-32`):

1. **Controller (`host/`, TypeScript SDK / Node CLI):** Compiles declarative policy/VFS configs, runs Tier-3 JS hooks and custom VFS providers, and speaks length-prefixed CBOR over `gondolind`'s stdin/stdout (either a local child process or a remote SSH pipe via `pi-env`).
2. **Daemon (`native/`, static Rust binary `gondolind`):** Supervises the VMM, prepares/validates qcow2 overlays, terminates virtio-net L2–L4 (`smoltcp`), runs HTTP/1.1 + TLS MITM + secret substitution + Tier-2 `djs` hooks + SSH egress proxy, and serves VFS over virtio-fs or `sandboxfs` RPC. Keeps a strict dependency budget of ≤26 third-party runtime crates (`native/deps-budget`: `gondolin-http`, `gondolin-qcow2`, `gondolin-wire`, `x509`, `url`, and `sshproxy` are all hand-written; `native/DESIGN.md:238-246`).
3. **Guest (`guest/`, static no-libc Zig binaries):** `sandboxd` (PID 1 so it reaps orphans), `sandboxfs`, `sandboxssh`, and `sandboxingress`, all single-threaded over `poll(2)` speaking `[u32be len][CBOR]` frames capped at `4 MiB` (`guest/ARCHITECTURE.md:28-55,151-183`).

### Three Hypervisor Backends (`docs/backends.md:3-17`, `native/crates/gondolind/src/`)
- **`krun` (default where available):** `libkrun` 1.19.8 via Zig helper `gondolin-krun-runner`, patched with `0001-virtio-fs-socket-backend.patch` for socket-backed virtio-fs (`krun.rs:39-41`). Auto-selected on macOS Apple silicon (HVF) and Linux KVM with krun kernel assets.
- **`qemu` (fallback / full-featured):** Minimal virtio-only device surface (`-nodefaults`, `-no-reboot`, `-nographic`, `virtio-rng`, `virtio-serial` ×4, `virtio-net`, optional `vhost-user-fs-pci` + QMP idle pause with automatic guest `time_sync`, `qemu.rs:178-194,443-489`, `idle.rs:1-34`). Appends `quiet` to the kernel cmdline because emulated UART logging alone costs "~0.9 s per boot" (`qemu.rs:531-547`).
- **`firecracker` (added in `b941ae92d`, explicit opt-in, Linux + root daemon):** Auto-selects **AWS Nitro Sandboxes** (`/dev/nitro_enclaves`) or falls back to Linux KVM (`firecracker.rs:15-17,103,147-219`). Uses **AF_VSOCK** (guest CID 3 → host CID 2 ports `1024..=1027`) in place of `virtio-serial`, a private network namespace (`CLONE_NEWNET` + persistent tap + `AF_PACKET`/`PACKET_VNET_HDR`, `tap.rs:12-24,135-160`), and Firecracker **`jailer`** by default (chroot, unprivileged uid/gid `1600000000 + pid`, RO bind-mounted kernel/rootfs, and cgroup v2 caps: `memory.max`, `cpu.max`, `pids.max = 64 + cpus`, `jailer.rs:36-45,157-177`).

### Disk Checkpoints & Untrusted qcow2 Validation
- `gondolin-qcow2` creates, grows, and rebases copy-on-write overlays in-process (no `qemu-img`), appending a `[json]["GONDCPT1"][u64be len]` trailer for checkpoints (`docs/snapshots.md:209-216`).
- Before booting any untrusted qcow2, `validate_chain` rejects >64 backing layers, loops, non-regular files, protocol-prefixed backing names (`json:`, `nbd:`), encryption, extended L2, and external data files (*"libkrun's qcow2 driver even opens an external data file writable"*, `docs/security.md:461-503`).

---

## 2. Programmable Network & Secret Substitution (`createHttpHooks`)

- **Userspace L2–L4 (`smoltcp` 0.14, AnyIP):** Terminates every guest TCP SYN regardless of destination IP; drops all UDP except port 53 (`native/DESIGN.md:509-515`, `docs/security.md:170-180`).
- **Protocol sniffing (`gondolin-egress/src/lib.rs:216-347`, `classify.rs:4,63-93`):** Allows only explicit `tcp.hosts` mappings, HTTP/1.x (rejecting `CONNECT`), TLS `ClientHello`, or `SSH-` banners on configured ports; aborts everything else (`unknown-protocol`).
- **TLS MITM (`mitm.rs:49-196`):** Extracts SNI from `ClientHello`, mints an ECDSA P-256 leaf cert signed by the host CA (256-entry / 10-min LRU cache, ALPN forced to `http/1.1`), terminates TLS with `rustls`, and issues a fresh upstream request (`64 KiB` max head, `64 MiB` max body, 128 concurrent requests, 10s connect / 300s header-body timeouts).
- **DNS & SSRF/rebinding protection:**
  - Default `synthetic` DNS answers `A`/`AAAA` locally without upstream queries (blocks DNS tunneling, `gondolin-netstack/src/dns.rs:118-150`). `per-host` allocates `198.19.<hi>.<lo>` mappings so SSH/TCP proxies can recover hostnames.
  - `PolicyEngine` ignores guest DNS answers, resolves on the host (2s `CachingResolver`, `policy.rs:51`), checks `is_internal_ip` (blocking IPv4 RFC1918/loopback/link-local/CGNAT, IPv6 ULA/link-local, **plus IPv4-embedded IPv6 transition ranges: NAT64 `64:ff9b::/96`, 6to4 `2002::/16`, Teredo `2001:0::/32`**, `ip.rs:32-95`), and `GuardedConnector` re-checks the resolved IP at TCP connect time (`upstream.rs:120-141`).
- **Secret placeholders, redirect guards, and live rotation (`host/src/http/hooks.ts`, `gondolin-egress/src/secrets.rs`):**
  - Guest env receives placeholders (`<random-marker>.<name>` or `GONDOLIN_SECRET_<random>`). Real values never enter the guest.
  - Per hop (`http.rs:409-486,529-532`): `onRequest` → `apply_secrets` → `isRequestAllowed` + `isIpAllowed` → fetch → manual redirects (up to 10 hops; cross-origin redirects strip `Authorization` and `Cookie`).
  - `assert_secret_values_allowed_for_host` (`secrets.rs:36-121,257-395`) blocks `403` if a revoked, deleted, or wrong-host real secret appears in headers (including base64-decoded `Basic` auth) or query params—catching custom headers like `x-api-key` surviving a cross-origin redirect. `secretManager.updateSecret()` / `deleteSecret()` pushes `policy_update` live without restarting the VM.
- **Tier-2 embedded `djs` hooks (`gondolin-hooks-djs/src/lib.rs:1-46`):** Compiles JS/TS policy once into a `djs` snapshot and resets to it per request (`DEFAULT_FUEL = 50_000_000` ≈ 0.2s, `64 MiB` memory, `30s` timeout); faults fail closed (`502`).

---

## 3. Programmable VFS & Filesystem Hooks (`native/crates/gondolin-vfs/src/`)

- **`MountRouter` (`router.rs:19-67`):** Longest-prefix POSIX dispatch mounted at `/data` inside the guest and bind-mounted to target paths. Served via **virtio-fs** (`preadv` directly into guest RAM when unhooked, `virtiofs.rs:1-8`) or **`sandboxfs`** FUSE-RPC over `virtio-serial`/`vsock` (`MAX_RPC_DATA = 60 KiB`).
- **Hardened built-in providers:**
  - `HostProvider` (`host.rs:1-38,185-250`): `openat2(RESOLVE_BENEATH | RESOLVE_NO_SYMLINKS | RESOLVE_NO_MAGICLINKS)` on Linux (`O_NOFOLLOW` walk fallback), strips setuid/setgid (`CHMOD_ALLOWED_BITS = 0o1777`).
  - `ReadonlyProvider` (`layers.rs:13-114`): rejects writes and `W_OK` with `EROFS`.
  - `HideProvider` / `ShadowProvider` (`layers.rs:123-450`): hides sensitive paths (e.g. `.env`) or redirects writes (e.g. `node_modules`) to an in-memory upper layer; checks `realpath` and rejects cross-boundary `rename`/`link` with `EXDEV`.
  - `ObjectProvider` (`docs/vfs.md:322-397`): exposes arbitrary APIs/stores as POSIX files with a 256 MiB / 1s-TTL daemon cache.
- **`HookedProvider` (`hooks.rs:1-250`):** Synchronous blocking `before` RPC to controller (throw errno to veto); bounded non-blocking `after` event channel.

---

## 4. Measured Benchmarks & Test Depth

- **Verification:** 97 TS test files, 114 Rust files with unit/async tests, guest Zig tests run inside VMs, and **27 fuzz targets** (20 `cargo-fuzz` covering `egress_policy`, `hooks_djs`, `http_codec`, `netstack_stack`, `qcow2_parse`, `tls_client_hello`, `wire_cbor`, `x509_parse`; 3 Zig guest fuzzers; 4 TS fuzzers).
- **Numbers (`host/bench/results/SUMMARY.md`, Apple M5 Max QEMU 10.2.1; `docs/nitro.md:168-183`, EC2 `m7i.xlarge`):**
  - Cold boot (`create` → first `exec`): **907 ms** median (p95 `1,034 ms`); AWS Nitro `exec -- true`: **~1.05 s** (`0.74 s`–`1.28 s` start-to-connect for 256 MiB–4 GiB).
  - Warm `exec` RTT: **1.98 ms** (`argv`) / **2.46 ms** (`/bin/sh`), stdout/stdin **10.6–11.4 MB/s**.
  - Mediated HTTP(S): declarative **0.95 ms** HTTP / **4.08 ms** HTTPS (keep-alive `2.43 ms`), **128–181 MB/s**; Tier-3 no-op hooks add **~0.29 ms/req**; body-reading hooks drop downloads to **45.9 MB/s**.
  - VFS transport cliff: `realfs` large read **3,563 MB/s** (virtio-fs) vs. **12.5–49.2 MB/s** (`sandboxfs` FUSE-RPC); `untar` **2.37 s** vs. **13.2–46.9 s**.

---

## 5. Security Gaps & Caveats (Code-Verified)

1. **`allowedHosts` defaults to `["*"]`** (`host/src/http/hooks.ts:205-208`): Secrets stay scoped to their declared hosts, but any guest-readable file can still be exfiltrated to the public internet unless `allowedHosts` is explicitly pinned.
2. **Allowed-host exfiltration & secret reflection** (`docs/security.md:260-261,381-383,510-518`): Any header-echoing endpoint or writable API on an allowed host leaks substituted secrets or private data back to the guest or attacker.
3. **Opaque bypass channels:** WebSockets become uninspected `copy_bidirectional` tunnels post-`101` (`ws.rs:1-3,155`); `tcp.hosts` and `ssh` bypass HTTP hooks and secret substitution.
4. **Un-hooked VFS syscalls:** `HookedProvider` (`hooks.rs:210-250`) does not invoke `before`/`after` hooks on `symlink`, `readlink`, `access`, `utimes`, or `realpath`.
5. **Spreading `httpHooks` silently disables Tier-1 Rust policy:** Copying `{ ...createHttpHooks().httpHooks }` drops the non-enumerable `Symbol.for("gondolin.http.nativePolicy")` marker and forces every request through Tier-3 Node callbacks.
6. **Hooks see real secrets & can bypass egress:** `isRequestAllowed`, `onResponse`, and redirect-hop `onRequest` receive substituted real values (`docs/secrets.md:240-247`), and calling Node's `fetch()` inside a hook bypasses egress policy.
7. **DoS & root Firecracker daemon:** No default per-exec timeout or cgroups on QEMU/krun (`docs/security.md:39-41`), and Firecracker requires running `gondolind` as `root`.

---

## 6. How Gondolin Fits Into the Tradeoff Map (`lessons/06-control/`)

1. **Adds a middle option between `06e`'s no-network sandbox and raw host networking:** `06e` ([`lessons/06-control/sandbox.ts`](../lessons/06-control/sandbox.ts)) drops the network (`--unshare-all`) and routes external effects through narrow tools—ideal when the domain only needs a small set of typed actions. Gondolin adds an option for coding/ops agents that genuinely need `curl`, `git`, `npm`, or `uv` inside bash: keep networking on, but mediate HTTP/TLS on the host with placeholder secret substitution. Tradeoff: transport-layer mediation still doesn't replace business-intent hooks (`06g`'s plausible-lie `$45` refund or `06a`'s `afterDeny: "skip"`).
2. **Adds credential attenuation as another lever on `06g`'s lethal trifecta** (citing **CaMeL**, `docs/security.md:51-55`): Keeps real credentials outside the untrusted guest while closing raw-socket/DNS exfiltration channels—pairing with `06g`'s observation that once private data and a writable allowed host coexist, structural isolation alone cannot prevent semantic exfiltration over that allowed channel (`docs/security.md:381-383`).
3. **Splits policy into 3 execution tiers (`06a`/`07`):** Keeping common rules declarative in Rust (Tier 1) and complex rules in fuel-capped embedded `djs` snapshots (Tier 2) trades three execution models for avoiding the per-op IPC tax of host JS callbacks (Tier 3) when throughput matters.

---

## 7. Related Repos & References Found in `gondolin`

- **`earendil-works/djs`** (used directly by `gondolin-hooks-djs` for Tier-2 snapshot-reset JS hooks) and **`pi-mono` / `pi-env`** (remote daemon over SSH + coding-agent extension).
- **`libkrun`** (v1.19.8, patched for socket-backed virtio-fs) / **`libkrunfw`** (v5.2.1), **`firecracker-microvm/firecracker`** (v1.18+ Nitro Sandboxes), and **QEMU** (10.2.1).
- **`smoltcp`** (0.14), **`nodejs/node#61478`** (vendored upstream Node.js VFS proposal), **`trufflehog`** (v3.95.3 registry for `--host-secret` host discovery), **`browser-use/browser-use`** (example driving VM Chromium from host), and the **CaMeL** paper.
