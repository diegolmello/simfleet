# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses
[Semantic Versioning](https://semver.org/).

## [Unreleased]

### Added

- A shared server can run lanes for several repositories. Register additional trusted
  checkouts with `SIM_FLEET_PROJECT_ROOTS` or `projects.json`. Bare `lane down`
  now stops only the caller's lanes and its subagents' lanes in the current project.

- `simfleet lane up --env KEY=VALUE` (repeatable) adds variables to that lane's Metro only, on top of
  the project's `metro.env`, so one agent can run an e2e bundle (`--env RUNNING_E2E_TESTS=true`) while
  other lanes stay debug. The lane keeps them through `lane switch`; `lane up`, `lane list` and
  `lane env` show them. Invalid names and the variables simfleet sets for Metro are refused.
- Every lane's Metro runs with `TMPDIR` under `$TMPDIR/simfleet-metro/<hash of the lane's --env>`, so
  Metro's transform cache (which leaves inlined environment variables out of its key) is never shared
  between lanes with different `--env` values, nor with Metro runs outside simfleet. The first lane
  after upgrading starts with a cold cache.
- A subagent gets a lane of its own: with `SIMFLEET_SUBAGENT=<name>` set, `lane up` gives it a device
  no other lane holds, even in its parent's worktree, and `lane env`, `launch`, `wait`, `log`, `stop`
  and `open-url` find only its lane; from the parent they take its own lane, then its subagents'. The
  lane lives as long as the parent session. A bare `lane down`
  from the parent also stops its subagents' lanes; a subagent's stops only its own.
- `ios.xcodePath` in `project.json` names the Xcode that builds the project (the `.app` or its
  `Contents/Developer`). `native ensure` and `native plan` run iOS builds with `DEVELOPER_DIR` set to
  it, and its `xcodebuild -version` is part of the native fingerprint and the cache key.
- `SIM_FLEET_STATE_DIR` gives a server its own state folder, to test a simfleet branch beside the shared
  server. Such a server leaves alone every device it did not boot: no auto-slim and no unattended
  shutdown of pool devices.
- `simfleet native ensure ... --force` rebuilds the native shell even when the cache holds one,
  replaces the cached build, and reports `cacheOutcome: "forced"` (`force: true` on
  `POST /api/v1/native-builds/ensure`).
- `simfleet lane up --export` prints one `export SIMFLEET_LANE_ID=... SIMFLEET_DEVICE_ID=...
  RCT_METRO_PORT=... SIMFLEET_APP_ID=... AGENT_DEVICE_STATE_DIR=...` line (plus the agent-device
  platform and UDID or serial) instead of JSON, for `eval`. `simfleet lane env [--worktree <path>]
  [--platform ios|android]` prints the same line for the lane a worktree already holds, read-only.
  Backed by `GET /api/v1/lanes/{laneId}/env`.
- `simfleet lane wait <lane-id> [--timeout <seconds>]` and `simfleet lane launch <lane-id> --wait` block
  until the app loaded its JS bundle since the latest launch, and fail with the Metro bundling error,
  "Metro exited", or a timeout. Backed by `GET /api/v1/lanes/{laneId}/bundle`.
- `lane up` and `native ensure` refuse to start (HTTP 507) when the worktree, temp, DerivedData, or
  fleet-state volume has less than `SIM_FLEET_MIN_FREE_GB` free (default 15 GB), naming the free
  space, the floor, and the largest reclaimable caches in one line.
- Fixed lane pools: `lanes.iosSimulators`, `iosStockSimulators`, `iosTabletSimulators`, and
  `androidTabletAvds` join `androidAvds` / `androidStockAvds`. `lane up --tablet` uses the tablet pool,
  which always boots stock. `lane up` waits for a pool device to free (`--wait <seconds>`, default
  1800) and prints `appId` and a per-lane `agentDeviceStateDir`.

### Changed

- Server state lives in `~/Library/Application Support/simfleet` (state version 2) instead of a
  folder per project. At start, the shared server merges the project's old folder
  (`stateDirectoryName`, default `<projectName> Sim Fleet`) into it once: live lanes, claims, slim
  opt-outs, fleet boots, unhealthy marks and ended lanes. Lanes from the old folder keep their
  agent-device folder and Metro log there. The old `state.json` is not changed, and a `MIGRATED` file
  marks the folder. A server with `SIM_FLEET_STATE_DIR` merges nothing. An older simfleet reads only
  the old folder, so after a rollback it does not see lanes started after the merge.
- Each lane records its project and agent-device folder; launch, switch and deep links use the
  lane's project.
- The native fingerprint (seed `sim-fleet-native-v2`) now hashes untracked, non-ignored files under
  `ios/` and `android/`, walks those folders when git is unavailable, adds `Gemfile.lock`, and hashes
  the native folders (`ios`, `android`, `cpp`, `common`, `apple`, react-native's `React*` and
  `Libraries`) and podspecs of every `dependencies` and `devDependencies` entry, workspace packages
  included. File hashes are memoized in `fingerprint-memo.json` in the native cache directory.
- `lane up` never creates simulators or AVDs; a full pool waits instead.
- `sim`/`emu` boot, shutdown, slim, restore, tune, input, `ui`, and screenshot refuse (409) a device
  another session holds; requests without an agent identity may only watch. Stopping a lane needs
  the caller's agent identity.
- `lane.bundleId` is the Android package on Android lanes.

### Fixed

- The lane pools in `project.json` (`lanes.*`) take effect on the next `lane up` without restarting
  the server; the server re-reads them on every lane pick, unattended-shutdown sweep and auto-slim
  pass. A device removed from a pool keeps the lane holding it until `lane down`, and auto-slim leaves
  alone any device a stock or tablet lane holds; the dashboard shows why auto-slim skips a device.
  Adding a device to a pool also takes effect at once for the unattended-shutdown sweep: a simulator
  or emulator booted by hand with no lane or claim is shut down once it has been idle, and on iOS
  that covers every simulator with that name. A `project.json` that does not parse, has no `lanes`,
  or has a pool that is not a list of device names keeps the last valid pools and logs a warning
  whenever the problem changes. `"lanes": {}` drops every fixed pool: slim lanes then use any device
  outside a pool, and stock and tablet lanes fail until a pool is set. At startup a bad pool stops
  the server and every `simfleet` command with an error naming it. Keys under `lanes` other than the
  six pools are ignored; one starting with `_`, such as `_comment`, is a comment, and any other
  logs a warning naming it, so a misspelled pool shows up in the server log.
- A worktree's first native build no longer forces a second one. A build can add files inside
  dependencies, such as the xcframeworks `react-native-audio-api`'s pod prepare script downloads, which
  changes the worktree's fingerprint. After a build, `native ensure` hashes the native inputs again; if
  the build only added files under `node_modules` and changed no existing input, the cache answers the
  new fingerprint with the build it just stored. Any other difference still rebuilds.
- A dependency's native code for one platform no longer changes the other platform's fingerprint.
  iOS hashes a dependency's `ios`, `apple`, `cpp` and `common` folders, Android its `android`, `cpp`
  and `common` folders, and both skip folders named after the other platform inside them (such as
  Android binaries an Android build downloads under `common/`). Finder `.DS_Store` files no longer
  count. Building Android in a worktree, or opening its folders in Finder, no longer turns its next
  iOS `native ensure` into a rebuild.
- A linked worktree uses its main checkout's `.sim-fleet/project.json` for the native fingerprint and
  cache, as the rest of simfleet already does, even when it has a copy of its own. Before, a worktree
  without one fell back to the generic `Sim Fleet` cache and the default fingerprint inputs, so it
  never reused builds from the main checkout or the project's cache. The main-checkout lookup ignores
  `GIT_DIR` and related variables inherited from a calling git hook.
- A dependency's native folder whose name differs in case from simfleet's list, such as
  react-native-reanimated's `Common/`, is hashed under its on-disk name. A symlinked native folder
  counts again, and a native folder that cannot be read no longer drops the dependency's other folders.
- `lane down` stops the agent-device daemon that ran in the lane's state directory
  (`agent-device daemon stop --state-dir`) before it deletes that directory; before, the daemon kept
  running with no lane and no state directory. When the daemon cannot be stopped, the directory stays,
  and the lane reaper retries every pass on each directory whose lane has ended.
- `eval "$(simfleet lane up --export)"` and `eval "$(simfleet lane env)"` fail when the command fails:
  it prints `false` on stdout, so the eval returns 1 instead of exporting nothing.
- The CLI rides out a server restart: it retries a refused connection for up to 30 seconds (reads also
  retry a dropped one) instead of failing at once.
- The native fingerprint covers Expo local modules: the native folders, podspecs and manifests of each
  module under `modules/` (or `expo.autolinking.nativeModulesDir`). Before, editing a local module's
  Kotlin or Swift reused a stale cached build, because those modules are autolinked without a
  package.json dependency.
- `lane up` stops an Android emulator that does not finish booting in time, marks the AVD unhealthy
  (`kind: "boot-timeout"`, with the cause and time, shown in `status` and `emu list`) and moves to the
  next pool device, instead of failing and picking the same AVD on the next run. A later passing health
  check or a successful `emu boot` clears the mark. Stopping an emulator whose console or adb never came
  up now ends its process.
- The lane reaper stops Appduct daemons whose worktree or `APPDUCT_STATE_DIR` no longer exists, so a
  daemon left by a deleted worktree stops holding its ports (such as 8443) for later e2e runs.
- Help flags (`--help`, `-h`) in `android.avdslimArgs` are dropped: avdslim subcommands ignore them and
  boot or slim the emulator anyway.
- Live Android video works with scrcpy 4. scrcpy 4 sends the video size in its own header and moved
  the packet flags, so the dashboard showed a bogus size, received no frames and stayed on
  "Connecting". simfleet now reads both the scrcpy 3 and scrcpy 4 formats, picked by the server's
  version.

## [0.1.1] - 2026-09-29

### Fixed

- "Open" on an iOS simulator works with Xcode 27, where Device Hub replaced Simulator.app. On macOS 27
  simfleet opens the device in Device Hub (`devices://device/open?id=<udid>`); older systems keep
  using Simulator.app, and each falls back to the other when it's missing. The dashboard names
  whichever app it will open.

## [0.1.0] - 2026-09-28

### Added

- Fleet server and CLI (`simfleet serve`, `simfleet …`) with a local HTTP/WebSocket API.
- Browser dashboard (React, shadcn) with a live device wall, focus view, inspector, agents and host
  views, light/dark themes, and full keyboard and screen-reader support.
- iOS simulators slimmed with SimSlim and streamed over MJPEG through Baguette.
- Android emulators booted and slimmed with avdslim (2 GB guest RAM by default), streamed as live H.264
  through scrcpy's device server with direct touch, scroll, key, and text input; screenshot polling
  fallback.
- Auto-slim for devices booted outside the fleet, with explicit stock opt-outs.
- Lanes: one worktree, one device, one leased Metro port per environment range; Android lanes via
  `adb reverse`.
- Native build cache with fingerprinting and single-flight builds, exposed as an Expo
  `buildCacheProvider` (`simfleet/build-cache`).
- Agent attribution for Claude Code and Codex sessions, device claims, and a macOS menu-bar icon.
- `simfleet init`, `simfleet skill install`, and a bundled agent skill.
- Documentation site at https://entropyconquers.github.io/simfleet, deployed from `docs/`.

[Unreleased]: https://github.com/entropyconquers/simfleet/compare/v0.1.1...HEAD
[0.1.1]: https://github.com/entropyconquers/simfleet/compare/v0.1.0...v0.1.1
[0.1.0]: https://github.com/entropyconquers/simfleet/releases/tag/v0.1.0
