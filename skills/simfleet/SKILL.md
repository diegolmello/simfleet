---
name: simfleet
description: >
  Operate a simfleet device fleet: slimmed iOS simulators and Android emulators, parallel React Native
  worktree lanes with leased Metro ports, the native build cache, and per-agent device claims. Use this
  skill whenever a project has `.sim-fleet/project.json` and an agent needs to boot or slim a simulator
  or emulator, run one or more worktrees on devices, allocate or inspect Metro ports, launch an
  environment/build variant, tap/type/inspect a device, claim a device for its session, or diagnose
  simulator RAM — even when the request only says "run this branch", "open the simulator", or "fix a
  Metro port collision".
---

# simfleet

simfleet is one control plane for every simulator, emulator, Metro server, and lane on this Mac. The
browser dashboard and this CLI operate the same state. Never start a second dashboard, an unmanaged
Metro, or a device outside the fleet.

## Setup

One server can serve several repositories. Register extra trusted checkouts at startup
with `SIM_FLEET_PROJECT_ROOTS` (absolute paths separated by colons) or a JSON array in
`~/Library/Application Support/simfleet/projects.json`. Run commands inside the target
worktree. Check `simfleet status` for the active project and the registered projects.

```bash
bun add -g simfleet            # or: bunx simfleet <command>
simfleet version
simfleet serve                 # dashboard + API on http://127.0.0.1:8790, menu-bar icon
```

Host tools: `brew install mobai-app/tap/simslim baguette watchman` (iOS) and
`brew tap kdbhalala/avdslim https://github.com/kdbhalala/avdslim.git && brew install avdslim scrcpy`
plus the Android SDK (Android). avdslim subcommands ignore `--help` and run (`avdslim start --help`
boots and slims an emulator): read `avdslim --help` at the top level, or its source. Commands run from
any checkout or worktree of a project with `.sim-fleet/project.json`; simfleet resolves the main
checkout. Set `SIM_FLEET_URL` only when the server runs at another origin.

```bash
simfleet status                # host RAM, worktrees, lanes, Metros, simulators, emulators, agents
simfleet ports                 # environment port ranges and live leases
simfleet sim list | emu list | lane list | agents
```

Read [`references/ios-sim-keyboard.md`](references/ios-sim-keyboard.md) when an iOS simulator shows a cursor but no software keyboard, or Simulator.app seems missing on Xcode 27.

Read [`references/api.md`](references/api.md) when the CLI lacks an operation or another program needs
the HTTP/WebSocket contract.

## Rules

- **Devices are always slim unless the user or the feature needs stock** (`lane up --stock`, or
  `lane up --tablet` for an iPad / Android tablet, which is always stock). Boot with
  `simfleet sim boot <udid>` / `simfleet emu boot <avd>`; both apply and verify the slim profile. Do not
  boot fleet devices with `xcrun simctl boot`, Xcode, Android Studio, or another tool's boot command.
  The server auto-slims strays (Android live; iOS only in its first minutes, because SimSlim reboots).
  Use `lane up --stock` when the feature needs what slim disables, or to recheck a failure seen only on
  slim. Use `sim restore` or `emu restore` only on explicit request, and `slim` afterwards.
- **Get every device from `simfleet lane up`** (`--stock` / `--tablet` when needed). Do not boot, pick,
  or create devices yourself. The fleet is a fixed pool; it never creates simulators or emulators.
- **Pin agent-device to the lane.** `lane up` prints `agentDeviceEnv` in its JSON and the same values
  in one `export` line on stderr: `AGENT_DEVICE_STATE_DIR`, `AGENT_DEVICE_PLATFORM`, and
  `AGENT_DEVICE_UDID` (iOS) or `AGENT_DEVICE_SERIAL` (Android). Set all of them on every
  `agent-device` command that drives the lane's device, and open the app by the printed `appId`. The
  state directory alone does not pick a device ("AMBIGUOUS_MATCH: 5 devices match"); the UDID/serial
  variables do, exactly like `--udid`/`--serial`. Never pass an emulator serial to `--device`, which
  takes a device name ("DEVICE_NOT_FOUND ... Did you mean --serial").
- **Claim what you hold.** Every CLI call from a Claude Code or Codex session is attributed to the
  device it touches. Run `simfleet claim <udid-or-avd> "what you are doing"` before a long task and
  `simfleet release <udid-or-avd>` when done. Claims are exclusive: claiming, starting a lane on, or
  driving (`sim`/`emu` boot, shutdown, slim, restore, input, `ui`, screenshot) a device another live
  session holds fails with 409 naming the holder. A session idle for 30 minutes loses its lanes and
  claims; run `lane up` again when you come back.
- **Lanes own ports.** A React Native or Expo debug lane leases its Metro port from the environment's range.
  Release lanes and One lanes embed JavaScript. Never pick ports by hand, hash branch names into ports, or kill an
  unknown Node/Metro process — inspect `ports`/`status` and stop the owning lane.
- **Bundle identifiers are stable native identities**, never worktree identities. Metro-backed lanes select environments at runtime. One builds use the lane's environment.
- **JS-first.** For ordinary React Native changes: start a lane, wait for Metro, launch. Build natively
  only when native inputs changed, and only through `native plan` / `native ensure` (fingerprinted,
  single-flight, shared across agents) — never `expo run:ios`, CocoaPods, Xcode, or Gradle directly.
- Work in existing worktrees. Create one only when asked, via `simfleet worktree create`.
- Stop only lanes you started; stopping another live session's lane fails with 409.
- **Test a simfleet branch beside the shared server, never instead of it.** Other sessions' lanes live
  in the running server; stopping, restarting or replacing it (including its launch agent
  `dev.simfleet.serve`) ends them. Serve the branch on its own port and state folder, from the app's
  checkout, and point the CLI at it:

  ```bash
  SIM_FLEET_UI_PORT=8791 SIM_FLEET_STATE_DIR=<abs-scratch>/simfleet-state bun <abs-simfleet-branch>/bin/simfleet.ts serve --no-tray
  SIM_FLEET_URL=http://127.0.0.1:8791 bun <abs-simfleet-branch>/bin/simfleet.ts lane up ios --device <id> --export
  ```

  A server with its own state folder leaves alone every device it did not boot (no auto-slim, no
  unattended shutdown), but it cannot see the shared server's lanes and claims: pass `--device` with
  a device that `simfleet status` shows shut down and unclaimed, and `lane down` before stopping it.

## Run a worktree on a device

Run `lane up` to claim a device. Metro-backed lanes also get a leased port.

```bash
eval "$(simfleet lane up ios --export)"   # or: android  [environment] [--device <udid|avd>] [--stock] [--tablet] [--env KEY=VALUE] [--wait <seconds>]
simfleet lane device ios snapshot -i
simfleet lane device ios press @e22 --settle
eval "$(simfleet lane env --platform ios)" && agent-device ...   # other operations
```

For the default local fleet and Homebrew Node and agent-device in `/opt/homebrew/bin`, run
`simfleet lane device ios|android` directly from the worktree root on your own active lane.
It accepts only `snapshot -i`, `press @e22` or `press x y` with optional `--settle`, `scroll down`,
`wait stable`, `back` and `screenshot .scratch/evidence.png` (new file, no symlinks). Use current
refs. Keep the same subagent identity. If a trusted absolute launcher is configured, use its
exact path. For other commands refresh the lane environment on every call.

When `lane up` or `lane env` fails, it prints `false` on stdout, so the `eval` returns 1 and an `&&`
chain stops; no `test -n "$SIMFLEET_LANE_ID"` guard is needed.

`--export` prints one line instead of JSON: `export SIMFLEET_LANE_ID=... SIMFLEET_DEVICE_ID=...
RCT_METRO_PORT=... SIMFLEET_APP_ID=... AGENT_DEVICE_STATE_DIR=... AGENT_DEVICE_PLATFORM=...
AGENT_DEVICE_UDID=...` (`SIMFLEET_SERIAL`/`AGENT_DEVICE_SERIAL` on Android). `simfleet lane env
[--worktree <path>] [--platform ios|android]` reprints it read-only for the lane this worktree already
holds, so after context compaction run that; never pipe `lane up` through `tail`, re-parse `lane list`, or
invent an `AGENT_DEVICE_STATE_DIR`: take it from this line.

Pass a specific pool device with `--device <udid|avd>` (for example `simfleet lane up ios --device
9215283A-...`); do not pad positionals with `""` to reach it.

Run it from inside the worktree. It starts the server if needed, picks a device from the project's pool
that no other session holds (a shut-down one, or one this session already claims), claims it, and boots
the device. For Metro-backed lanes it leases a port and starts Metro. It prints JSON with `laneId`, `deviceId`
(`serial` on Android), `port`, `metroUrl`, `appId` (the iOS bundle id or the Android package), and
`agentDeviceStateDir`. Running it again returns the same lane. It never takes a device another session
holds or one booted outside the fleet, and it never creates one: when every pool device is taken it
prints one line on stderr naming the holders and waits for a device to free (30 minutes by default,
`--wait <seconds>` to change, `--wait 0` to fail at once), then exits non-zero listing the holders.

Add `--stock` when the feature needs what slim disables (remote push, universal links, photos,
Keychain, contacts, widgets, Siri; on Android camera, TalkBack/TTS, calendar), and `--tablet` for an
iPad or Android tablet (always stock). Slim, stock, and tablet devices are separate pools listed in
`.sim-fleet/project.json` (`lanes.iosSimulators`, `iosStockSimulators`, `iosTabletSimulators`,
`androidAvds`, `androidStockAvds`, `androidTabletAvds`); a lane never converts one into another, and an
explicit `deviceId` must be in the pool for the flags you pass. The server re-reads these pools on
every `lane up`, so a device added to the main checkout's project.json counts at once, with no
server restart; one removed while a lane holds it stays with that lane until `lane down`. Add only
devices you can lose: once a pool names a device, the fleet shuts it down when it sits idle with no
lane or claim, and on iOS that covers every simulator with that name. If a feature fails only on a
slim device, re-check on a `--stock` lane before calling it an app bug.

Add `--env KEY=VALUE` (repeatable) when the JS bundle needs a build-time variable on this lane only,
such as an e2e lane: `eval "$(simfleet lane up ios --env RUNNING_E2E_TESTS=true --export)"`. The
variables go into this lane's Metro on top of the project's `metro.env`, stay through `lane switch`,
and show as `metroEnv` in `lane up`, `lane list`, and the `/env` JSON, and as `Metro env: ...` on
stderr of `lane up` and `lane env`. Each distinct `--env` set gets its own Metro transform cache, so a
bundle never mixes inlined values from another lane. A worktree that already has a lane with other
`--env` values refuses with 409: `lane down` first. Names simfleet sets itself (`NODE_ENV`,
`METRO_PORT`, `TMPDIR`, `NODE_OPTIONS`, `EXPO_NO_*`) are refused.

Fleet devices keep whatever the previous session left, so before handing a device out `lane up`
checks it and repairs what it can, and reports both in `health` (`repaired`, `causes`, `skipped`):

- Android: no lock-screen PIN/pattern, lock screen disabled and keyguard dismissed, the global
  force-RTL debug flag off, font scale 1.0, locale en-US, a working network (Wi-Fi toggled once if
  not), and the app's data cleared with `pm clear <appId>` when it is installed.
- iOS: language en-US, region en_US, no forced RTL writing direction, default content size (`large`),
  and the app uninstalled with its App Group containers emptied, so `native ensure` installs it fresh.
  Simulators share the host network, so there is no network check.

Every new lane therefore starts signed out with default settings: sign in again after `lane up`
(`lane switch` below keeps the device and does not reset it). A device it cannot repair (a PIN whose
value is unknown, no network after one retry, a locale it cannot set) is marked unhealthy with its
causes and the lane takes the next pool device; `lane up` prints `Skipped <device> is unhealthy:
<causes>` on stderr, and `status`, `sim list` and `emu list` show the device's `unhealthy` causes.
An Android device that does not finish booting in time is stopped and marked unhealthy the same
way, and the lane takes the next pool device. Lanes skip a marked device until a human fixes it and
runs `simfleet lane up <platform> --device <id>`, which checks it again and clears the mark when it
passes; a successful `simfleet emu boot <avd>` also clears a boot-timeout mark. Report an unhealthy device to the user with
its causes; do not try to work around it.

For a Metro-backed lane, install the app if it is missing, then launch it and wait for its bundle.

```bash
simfleet lane launch [lane-id] --wait   # points the app at the lane's Metro, (re)starts it, blocks until the JS bundle loaded
simfleet lane wait [lane-id] [--timeout <seconds>]   # same wait on its own (default 600 s)
simfleet lane open-url [lane-id] <path-or-url>
```

Without a lane id, `launch`, `wait`, `log`, `stop` and `open-url` act on this worktree's lane; add
`--platform ios|android` when the worktree holds one of each. `-h` after any subcommand prints its usage.

On Metro-backed lanes, wait for the bundle with `lane launch --wait` or `lane wait`, never by grepping `lane log`: Metro
prints no "100%" line, and a failed build prints the same `BUNDLE ./index.js` line as a finished one.
`lane wait` exits 0 once the app loaded its bundle since the latest `lane launch`, and non-zero with
the Metro bundling error, "Metro exited", or a timeout.

- Build natively only through `native plan` / `native ensure <abs-worktree> <deviceId|serial> debug`,
  then `lane launch`. The lane's `deviceId` (iOS) or `serial` (Android) picks the platform.
- For cached builds, the native fingerprint covers `ios/` or `android/` (tracked and untracked, minus ignored files),
  root manifests and lockfiles, `patches/`, the native folders and podspecs of every package.json
  dependency, workspace packages included, and the native folders of every Expo local module (each
  folder under `modules/`, or `expo.autolinking.nativeModulesDir`). JS never changes it. If `native ensure` still reuses a
  build you know is stale, add `--force`: it rebuilds, replaces the cached build, and reports
  `cacheOutcome: "forced"`.
- iOS: Expo projects are prebuilt first; `framework: "react-native"` projects build the checked-in
  `ios/` as is, run CocoaPods only when `Pods/Manifest.lock` differs from `Podfile.lock`, and use the
  scheme named after the app project (override with `nativeShells.<mode>.xcodeScheme`).
- One iOS projects set `framework: "one"` and configure both `nativeShells` modes with an empty
  `scheme`, an `appName` matching `.one/native/ios-simulator/<appName>.app`, and the app's
  `bundleId`. Keep the required environment `portRange` entries, which One does not use. Start the
  simulator with `simfleet lane up ios`, then run
  `simfleet native ensure <worktreePath> <udid> debug` with the lane's worktree, simulator UDID and mode.
  This always rebuilds with `bun run build:ios` using the lane's environment and installs the app.
  Rerun it after source changes or a SimFleet server restart. `simfleet lane launch --wait`
  waits only for `simctl launch` to succeed. One has no Metro or JavaScript bundle wait, and this
  flow supports iOS only.
- Android (`framework: "react-native"` only): `:app:assemble<Mode>` for the host ABI; a differently
  signed copy already on the device is uninstalled, then replaced.
- Never start Metro yourself; the lane's Metro is the only one this worktree should use.

If `lane up` or `native ensure` fails with 507 "Not enough disk space", stop and report that line as
BLOCKED: it names the free space, the floor (`SIM_FLEET_MIN_FREE_GB`, default 15 GB), and the largest
reclaimable caches. When a read-only cleanup estimate is available, such as a tool's `--dry-run`, include
what it would free. Never delete caches to get past it unless the user asks, and never run two cold
`native ensure` builds at once on a nearly full disk.

If launch reports Metro not ready, read `simfleet lane log <lane-id>` and fix the actual Metro error
while keeping the lease.

### Give each device subagent its own lane

Subagents inherit their parent's session id, so without a name every subagent shares the parent's
lane and device, and their taps land in each other's runs. A subagent that drives a device sets
`SIMFLEET_SUBAGENT` to a short name of its own (letters, digits, `.`, `_`, `-`) on every simfleet
command:

```bash
export SIMFLEET_SUBAGENT=ios-login && eval "$(simfleet lane up ios --export)"
export SIMFLEET_SUBAGENT=ios-login && eval "$(simfleet lane env --platform ios)" && agent-device ...
export SIMFLEET_SUBAGENT=ios-login && simfleet lane down <lane-id>
```

With a name, `lane up` takes a device no other lane holds, even in the parent's worktree, and
`lane env`, `launch`, `wait`, `log`, `stop` and `open-url` find only that subagent's lane; run from the
parent without a lane id, they take the parent's own lane, then its subagents' lanes. The export
line carries `SIMFLEET_SUBAGENT`, so commands after the `eval` in the same shell keep it. The lane lasts
as long as the parent session. When briefing device subagents, give each a distinct name and the three
lines above. Each one holds a pool device, so more subagents than pool devices wait in `lane up` for
one to free; do not hand-roll sleep loops around it.

### Compare two worktrees (A/B) on one lane

A Metro-backed lane can move between worktrees without giving up its device, claim, lane id, agent-device state,
or Metro port. `lane switch` stops the lane's Metro, starts Metro from the other worktree on the same
port, and prints the two commands that follow; the app's data and the signed-in user stay.

```bash
cd /abs/branch-worktree && simfleet lane up android        # once; note laneId and serial
simfleet native ensure /abs/branch-worktree <serial> debug && simfleet lane launch <lane-id> --wait
# ...capture side A...
simfleet lane switch <lane-id> /abs/develop-worktree     # prints the next two commands
simfleet native ensure /abs/develop-worktree <serial> debug && simfleet lane launch <lane-id> --wait
# ...capture side B; switch back to /abs/branch-worktree the same way...
```

`native ensure` reuses the cached build for each side and installs only when the two sides' native
fingerprints differ; an install keeps the app's data unless an Android build is signed differently,
and when only JS differs it is a no-op. Sign in once per lane, not once per side. Run `lane down <lane-id>` at the end, not between sides.

## Drive a device

Inspect semantically before using coordinates, then verify with another `ui` call.

```bash
simfleet sim ui <udid> [x y]                       # accessibility tree / hit test (points)
simfleet sim tap|double-tap <udid> <x> <y>
simfleet sim swipe <udid> <x1> <y1> <x2> <y2>
simfleet sim type <udid> "text" ; simfleet sim key <udid> Enter
simfleet sim button <udid> home ; simfleet sim rotate <udid> landscape-left
simfleet sim open-url <udid> 'myapp://path'

simfleet emu ui <avd> [x y]                        # UIAutomator tree (device pixels)
simfleet emu tap|swipe|type|key|button|open-url|dev-menu <avd> ...
simfleet emu screenshot <avd> /abs/out.png
```

When the app registers Appduct tools (`appduct_*` MCP tools), read
[`references/appduct.md`](references/appduct.md) before the first connect: sessions die on every relaunch.

Android devices are addressed by AVD name (the `emulator-5554` serial only exists while running).
Android lanes are debug-only; `lane launch` sets up `adb reverse` and opens the dev client (or, for
`framework: "react-native"`, pins the app's Metro host to the lane port), which must already be installed.

## Stop

Run `simfleet lane down <lane-id>` as soon as the device is no longer needed, so a waiting agent gets it:

```bash
simfleet lane down <lane-id>            # your lane: Metro, port, claim, agent-device state dir, and the device it booted
```

Pass the lane id. A bare `lane down` stops every lane of this session in the current project, its subagents' lanes included;
a subagent's bare `lane down` (with `SIMFLEET_SUBAGENT` set) stops only its own.

Lanes whose Claude Code session exits or sits idle for 30 minutes are torn down automatically, and
devices the fleet booted shut down after 30 minutes unattended, but do not rely on it: run `lane down <lane-id>`
when the work is done. A lane command on a lane that already ended answers 410 with when and why it
ended; run `lane up` for a new lane. `lane down` on an ended lane succeeds and reports `alreadyEnded`.

## Report

State the lane ID, worktree/branch, device, environment/mode, bundle ID, Metro port and health (or
embedded delivery), whether the device is slim, and whether the native artifact was reused or rebuilt.
Metro health or a successful launch is not proof a feature works; include UI evidence of the feature
itself. Any video in that evidence goes through the `evidence-video` skill.
