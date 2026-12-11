# One-Time Spygame Setup on `spain` (Headless Surface A + `xvfb-run` Surfaces B/C)

Run these steps once on `spain` so `rioja`'s `cloud-sweep` runner can execute
both Surface A (`HeadlessSpygameBridge`) and Surfaces B/C (`LoveSpygameBridge`)
sweeps from the Private Tasting Room (`:8443`).

## Pinned Versions (from PATH//HACK)

- **LÖVE:** `11.5` (`game/product.env`: `LOVE_VERSION="11.5"`)
- **Headless LuaJIT:** `LuaJIT 2.1.1700008891` (commit `43d0a19158ceabaa51b0462c1ebc97612b420a2e`, built and cached by `./tools/harness_lua.sh` into `<SPYGAME_DIR>/.harness-lua/bin/luajit`)

## 1. Install Packages (Ubuntu Server)

```bash
# Surface A (building pinned LuaJIT via ./tools/harness_lua.sh):
sudo apt update && sudo apt install -y build-essential git

# Surfaces B & C (LÖVE 11.5 + headless Xvfb + Mesa software OpenGL):
sudo apt install -y love xvfb libgl1-mesa-dri libglx-mesa0
love --version   # confirm 11.5
```

> If Ubuntu's `apt` ships an older LÖVE than `11.5`, install the official
> LÖVE `11.5` `.deb`/AppImage or use PATH//HACK's `flake.nix` (`nixpkgs 0.2411.*`)
> and point `SPYGAME_LOVE_BIN=/path/to/love-11.5` in `/srv/chorizo/job.env`.

## 2. Clone PATH//HACK & Build Pinned LuaJIT

```bash
git clone <spygame-repo-url> /srv/spygame
cd /srv/spygame
./tools/harness_lua.sh
# Verifies /srv/spygame/.harness-lua/bin/luajit reports LuaJIT 2.1.1700008891
```

## 3. Wire `SPYGAME_DIR` into `rioja`'s Job Env

Add to `/srv/chorizo/job.env`:

```bash
SPYGAME_DIR=/srv/spygame
# Optional: override love binary path if not on PATH as `love`
# SPYGAME_LOVE_BIN=/usr/bin/love
```

`envs/spygame/love.ts` automatically wraps `love` in
`xvfb-run -a -s "-screen 0 1280x800x24"` with `LIBGL_ALWAYS_SOFTWARE=1` and
`SDL_AUDIODRIVER=dummy` whenever `DISPLAY` is unset on Linux.

## 4. Quick Smoke Check on `spain`

```bash
# Surface A (headless LuaJIT):
SPYGAME_DIR=/srv/spygame ./run envs/spygame/smoke.ts

# Surfaces B/C (LÖVE 11.5 under xvfb-run):
SPYGAME_DIR=/srv/spygame ./run envs/spygame/smoke-love.ts
```

## Future Improvement: Versioned Eval-Build Tarball (Keeping the Full Repo Off `spain`)

When PATH//HACK updates next, replace the full git checkout on `spain` with a
small, versioned "eval build" tarball (e.g. `path-hack-eval-<sha>.tar.gz`
produced by PATH//HACK's CI or a build script) unpacked to `/srv/spygame` (or
`/srv/spygame-builds/<sha>` with a symlink).

Compared to a shipping Steam build, the eval tarball only needs **four** things
kept intact:

1. **Keep the `--bridge <path>` hook + `debug.*` modules** (`game/main.lua`,
   `game/debug/commands.lua`, `game/debug/census.lua`): both `love_bridge.lua`
   and `bridge.lua` rely on `debug.commands` and `--bridge`, which a release or
   Steam cut may strip.
2. **Keep loose `game/` + `game/tests/` files (for Surface A headless):**
   `bridge.lua` runs under standalone `luajit` and requires
   `game/tests/harness.lua` and `game/tests/bot_driver.lua` via `package.path`.
   A zipped `.love` archive works for Surfaces B/C (`love path-hack.love --bridge ...`),
   but standalone `luajit` needs loose `game/` + `game/tests/` on disk — a
   tarball containing `game/` (including `game/product.env`) + `tools/harness_lua.sh`
   covers both surfaces in a few MB.
3. **Windowed override for packaged builds (`PATHHACK_FULLSCREEN=0`):**
   `game/conf.lua` defaults packaged builds to fullscreen; pass
   `PATHHACK_FULLSCREEN=0` alongside `PATHHACK_WIDTH=1280` and
   `PATHHACK_HEIGHT=800` so `1280×800` screenshots stay deterministic under
   `Xvfb`.
4. **No Steam client dependency:** ensure the eval build runs cleanly with
   Steamworks disabled/stubbed on headless `spain`.

**Bonus:** Caching the pinned LuaJIT once in `/srv/spygame-luajit` via
`HARNESS_LUA_DIR=/srv/spygame-luajit` decouples the runtime cache from the game
build tarball, making it trivial to pin exact game commits (`<sha>`) to `spain`
sweeps and compare harness runs across game builds.
