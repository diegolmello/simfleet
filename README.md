<h1 align="center">simfleet</h1>

<p align="center">
  <strong>One control plane for parallel React Native work on macOS.</strong><br>
  Slimmed iOS simulators and Android emulators, a live browser dashboard, leased Metro ports,<br>
  a shared native build cache, and per-agent device attribution for Claude Code and Codex.
</p>

<p align="center">
  <a href="https://github.com/entropyconquers/simfleet/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/entropyconquers/simfleet/actions/workflows/ci.yml/badge.svg"></a>
  <a href="https://www.npmjs.com/package/simfleet"><img alt="npm" src="https://img.shields.io/npm/v/simfleet?color=0d9488"></a>
  <a href="LICENSE"><img alt="MIT license" src="https://img.shields.io/badge/license-MIT-0d9488"></a>
  <img alt="macOS" src="https://img.shields.io/badge/platform-macOS-lightgrey">
</p>

<p align="center">
  <a href="https://entropyconquers.github.io/simfleet/docs/"><strong>Documentation</strong></a> ·
  <a href="https://entropyconquers.github.io/simfleet/docs/quickstart/">Quickstart</a> ·
  <a href="https://entropyconquers.github.io/simfleet/docs/api-reference/">API reference</a>
</p>

<p align="center"><img src="docs/public/images/hero.webp" alt="Three iPhones running a demo app in front of a display showing the simfleet dashboard with fourteen slimmed simulators running at once" width="900"></p>

https://github.com/user-attachments/assets/96422e28-f5a8-400b-b8d9-9a2530fa1eda

---

Running several branches of a React Native app at once usually means five simulators eating 4 GB each,
Metro servers fighting over port 8081, native rebuilds every time you switch environments, and coding
agents stepping on each other's devices. simfleet turns that into one managed fleet:

- **Always slim.** Every iOS simulator is trimmed with [SimSlim](https://github.com/MobAI-App/simslim)
  (about 3.8 GB → 1.3 GB) and every Android emulator with
  [avdslim](https://github.com/kdbhalala/avdslim) (`-lowram`, host GPU, ~45 background packages
  disabled). Devices booted any other way (Xcode, Android Studio, `simctl`) are slimmed automatically.
- **One live dashboard.** Every booted device streams into a browser wall you can drive directly: iOS
  over MJPEG, Android as hardware H.264 through [scrcpy](https://github.com/Genymobile/scrcpy)'s device
  server with real touch down/move/up (15–80 ms input-to-frame on an M-series Mac).
- **Lanes, not port juggling.** A lane pairs one worktree with one device from the project's pool.
  Metro-backed lanes lease a port from the environment's range. Lanes refuse to steal a device,
  worktree, or port, and wait for a pool device to free instead of creating one.
- **Native builds once.** An Expo `buildCacheProvider` fingerprints native inputs (JS excluded) and
  single-flights misses, so ten agents on JS-only branches share one build, and switching
  staging/production never rebuilds native.
- **Know which agent is where.** Every CLI call from a Claude Code or Codex session is attributed to the
  device it touches; sessions can claim devices. A menu-bar icon shows who is driving what.

## Requirements

- macOS, [Bun](https://bun.sh) ≥ 1.1
- iOS: Xcode, plus `brew install mobai-app/tap/simslim baguette watchman`
- Android: the Android SDK (platform-tools and emulator, via `ANDROID_HOME` or
  `~/Library/Android/sdk`), plus
  `brew tap kdbhalala/avdslim https://github.com/kdbhalala/avdslim.git && brew install avdslim scrcpy`

Each platform is optional; `simfleet status` and the dashboard report what is missing.

## Quick start

```bash
bun add -g simfleet               # or run any command with: bunx simfleet <command>
cd path/to/your-app
simfleet init                     # writes .sim-fleet/project.json; set your real bundle IDs/schemes
simfleet skill install            # optional: teach Claude Code and Codex to use the fleet
simfleet serve                    # dashboard + API on http://127.0.0.1:8790 and the menu-bar icon
```

Then, in another terminal (or from an agent), from inside the worktree:

```bash
simfleet lane up ios        # free pool device + leased Metro port for this session (starts the server if needed)
simfleet lane launch <lane-id>
simfleet lane down <lane-id>  # Metro, port, claim, agent-device state dir, and the device the lane booted
```

Or step by step:

```bash
simfleet sim list                                     # iOS simulators with slim state
simfleet sim boot <udid>                              # boots slim and verifies it
simfleet lane up ios development                       # takes a pool device, leases a Metro port, starts Metro
simfleet lane launch <lane-id>                        # opens the dev client at that Metro
```

Android works the same way with AVD names:

```bash
simfleet emu boot Pixel_8_API_35                      # headless, 2 GB guest RAM, slimmed
simfleet lane up android                              # adb reverse + dev-client deep link on launch
```

### Keep the server running with launchd

A CLI call that finds no server starts one detached. To have the server start at login and restart
after a crash, install a launch agent labelled `dev.simfleet.serve`: when it is loaded, the CLI
restarts the server through `launchctl kickstart` instead of starting a second copy beside it.

Save as `~/Library/LaunchAgents/dev.simfleet.serve.plist`, with `PATH` holding the tools a lane needs
(node, adb, emulator, pod) and `WorkingDirectory` set to the app's checkout:

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>Label</key><string>dev.simfleet.serve</string>
	<key>ProgramArguments</key>
	<array><string>/path/to/bun</string><string>/path/to/simfleet/bin/simfleet.ts</string><string>serve</string></array>
	<key>WorkingDirectory</key><string>/path/to/your-app</string>
	<key>EnvironmentVariables</key>
	<dict><key>PATH</key><string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string></dict>
	<key>RunAtLoad</key><true/>
	<key>KeepAlive</key><true/>
	<key>StandardOutPath</key><string>/Users/you/Library/Logs/simfleet/serve.log</string>
	<key>StandardErrorPath</key><string>/Users/you/Library/Logs/simfleet/serve.log</string>
</dict>
</plist>
```

```bash
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/dev.simfleet.serve.plist
launchctl kickstart -k gui/$(id -u)/dev.simfleet.serve   # restart after upgrading simfleet
```

## Using the dashboard

Open http://127.0.0.1:8790 (or click the menu-bar icon). The wall shows every simulator and emulator
with state, memory footprint, slim status, lane, and attached agents. Open a device to control it:
click to tap, drag to swipe, scroll to scroll, press <kbd>Enter</kbd> to send keystrokes and
<kbd>Esc</kbd> to release. The inspector has lifecycle actions, hardware buttons, text entry, deep links,
and lane controls. The page follows the system light/dark theme, is keyboard and screen-reader
accessible, and reloads itself when the dashboard is upgraded.

The menu-bar icon starts with `simfleet serve` (disable with `--no-tray` or `SIM_FLEET_TRAY=0`) or on its
own with `simfleet tray`. Left-click opens the dashboard; right-click lists devices and their agents.
The helper is compiled from `tray/SimFleetTray.swift` with `swiftc` on first use and cached in
`~/Library/Caches/simfleet`.

## CLI

Run `simfleet help` for everything. The most used commands:

| Command | What it does |
| --- | --- |
| `simfleet serve [--no-tray]` | Dashboard, API, auto-slim loop, and menu-bar icon |
| `simfleet status` · `ports` · `agents` | Fleet state, Metro leases, live agent sessions |
| `simfleet sim boot\|slim\|restore\|shutdown <udid> [--stock]` | iOS lifecycle (slim by default) |
| `simfleet emu boot\|slim\|restore\|shutdown <avd> [--window] [--cold] [--stock]` | Android lifecycle |
| `simfleet sim\|emu ui <id> [x y]` | Accessibility / UIAutomator tree, or a hit test |
| `simfleet sim\|emu tap\|swipe\|type\|key\|button\|open-url <id> …` | Drive a device |
| `simfleet lane up [ios\|android] [env] [device] [--stock] [--tablet] [--wait <s>]` | Lease a free pool device and, for a Metro-backed lane, a port. Waits up to 30 min when the pool is full |
| `simfleet lane down <lane-id>` | Return the lane's Metro, port, claim, state dir, and the device it booted |
| `simfleet lane launch [lane-id] [--wait] [--timeout <s>]` | Launch the app. `--wait` waits for the Metro bundle on Metro-backed lanes and for simulator launch on One |
| `simfleet lane wait [lane-id] [--timeout <s>]` | For Metro-backed lanes, wait for the app to load its JS bundle since the latest launch |
| `simfleet lane open-url\|log\|stop [lane-id]` | Only Metro lanes support `log`. Commands default to the current worktree's lane (`--platform ios\|android` when it holds both) |
| `simfleet native plan\|ensure …` | Inspect the build plan or build and install the app |
| `simfleet claim <device> [note]` · `release <device>` | Hold a device for this agent session |
| `simfleet worktree create <name> <branch>` | Create a worktree prepared for the fleet |
| `simfleet init` · `skill install` | Project config and agent skill setup |

The CLI uses the local HTTP API. `GET /api/v1/capabilities` describes it, and
[`skills/simfleet/references/api.md`](skills/simfleet/references/api.md) documents it in full.

### Drive a leased device

From the worktree root, after opening the app on your lane, run one command at a time.
Replace `ios` with `android` as needed. Use a ref from the latest snapshot or a pair of
nonnegative integer coordinates. Only presses accept the optional `--settle` flag.

```sh
simfleet lane device ios snapshot -i
simfleet lane device ios press @e22 --settle
simfleet lane device ios press 120 360
simfleet lane device ios scroll down
simfleet lane device ios wait stable
simfleet lane device ios back
simfleet lane device ios screenshot .scratch/evidence.png
```

The command requires exactly one active lane owned by the calling session, including its
subagent name. It never acquires a device. It uses the lane's default agent-device session,
ignores user and project agent-device configuration, and rejects extra flags. Screenshots
require a new PNG under `.scratch`. The command creates `.scratch` if needed. Create any
nested folders first. Symlinks are rejected.

This path uses the fleet at `127.0.0.1:8790`, the standard macOS Application Support state
layout, and Node and agent-device installed in `/opt/homebrew/bin`. For other setups,
named sessions or operations, use the usual lane environment, for example
`eval "$(simfleet lane env --platform ios)" && agent-device open "$SIMFLEET_APP_ID"`.

#### Optional Codex rule

A [Codex prefix rule](https://developers.openai.com/codex/rules/) can allow these commands
outside the sandbox. Use it only on a trusted single-user host with a trusted local fleet.
First deploy a reviewed, pinned simfleet release outside all writable worktrees. Use a
protected launcher with a fixed Bun executable, disabled workspace dotenv and preload
configuration, and trusted session identity. Verify the launcher, its dependencies, the
agent-device daemon and the SDK are outside the agent's writable paths. If you cannot
ensure this, keep per-command approval.

```python
prefix_rule(
    pattern = ["/opt/simfleet/bin/simfleet", "lane", "device"],
    decision = "allow",
)
```

Replace the example path with the trusted launcher's absolute path. Invoke that exact path
directly, without shell or environment prefixes. Never allowlist a checkout, a link into one,
a bare command name, a shell, Bun or agent-device. The rule covers **every suffix**.
Review the validator again before upgrading. A press can change device settings or confirm
a dialog, and captures may contain sensitive content. Ownership depends on caller identity
and the local server. It cannot protect against a malicious local process or a concurrent
lane release. Keep the lease until the command exits.

## Agent skill

simfleet ships an agent skill that teaches Claude Code and Codex to use the fleet correctly: boot devices
slim, claim what they hold, let lanes own ports, and prefer the JS-first path over native rebuilds.

```bash
simfleet skill install              # ~/.claude/skills/simfleet and ~/.codex/skills/simfleet
simfleet skill install --project    # ./.claude/skills and ./.codex/skills, to commit with your app
simfleet skill install --claude     # only Claude Code (or --codex for only Codex)
```

Re-run it after upgrading simfleet. The skill lives in [`skills/simfleet`](skills/simfleet) if you prefer
to copy or adapt it; list it under `worktrees.skills` in `project.json` so new worktrees link it too.

**Attribution.** The CLI reads `CLAUDE_CODE_SESSION_ID` or `CODEX_THREAD_ID` and sends it with every
device request, so the dashboard shows which session touched which device (touches expire after 30
minutes). Other agents can set `SIMFLEET_AGENT` and `SIMFLEET_SESSION_ID`, or send the
`x-simfleet-agent` / `x-simfleet-session` headers. Subagents share their parent's session id; one that
needs its own device sets `SIMFLEET_SUBAGENT=<name>` to get lanes and claims of its own. `simfleet claim` attaches a session until it releases
the device or the Claude session exits.

To make every agent boot slim devices by default even outside simfleet projects, add a line like this
to `~/.claude/CLAUDE.md` or `~/.codex/AGENTS.md`:

```md
Boot iOS simulators and Android emulators slim unless I explicitly ask for stock: use
`simfleet sim boot` / `simfleet emu boot` in simfleet projects, otherwise `simslim on <udid>` and
`avdslim start <avd>`.
```

## Always slim

`sim boot` and `emu boot` apply and verify the slim profile, and `simfleet serve` checks every 15 seconds
for devices booted another way:

- **Android:** a running emulator without avdslim state is slimmed in place (no reboot).
- **iOS:** SimSlim needs a reboot, so a simulator is slimmed automatically only within its first 4
  minutes. An older unslimmed simulator is reported as `needs-reboot` (and shown as "Unslimmed" with a
  Slim button) rather than being interrupted mid-test.

Opt a device out with `--stock` on boot, or with `restore`; `slim` opts it back in. Disable auto-slim
entirely with `SIM_FLEET_AUTO_SLIM=0` or `"autoSlim": false`.

## Serve multiple projects

Start the server in the primary checkout. Register additional trusted repositories
with absolute paths to their configured checkouts.

```sh
SIM_FLEET_PROJECT_ROOTS="/work/music:/work/chat" simfleet serve
```

For a persistent setup, put a JSON array such as `["/work/music", "/work/chat"]`
in `~/Library/Application Support/simfleet/projects.json` or in
`$SIM_FLEET_STATE_DIR/projects.json` for an isolated server. The server reads
both sources at startup. Register each repository once. Its Git worktrees
share the same project configuration.

Run `simfleet lane up ios` from a worktree of either project. The dashboard
uses the selected worktree's app and environments. All projects share device
claims and port reservations. One uses its embedded iOS app without Metro.
`simfleet lane list` shows the fleet. A bare `simfleet lane down` stops only
your session's lanes in the current project, including its subagents' lanes.

## Project configuration

simfleet runs against the nearest directory containing `.sim-fleet/project.json` and resolves linked Git
worktrees to their main checkout (override with `SIM_FLEET_PROJECT_ROOT`).

```jsonc
{
  "schemaVersion": 1,
  "projectName": "my-app",
  "nativeShells": {
    "debug":   { "appName": "My App Dev", "bundleId": "com.example.app.dev", "scheme": "myapp-dev" },
    "release": { "appName": "My App",     "bundleId": "com.example.app",     "scheme": "myapp",
                 "androidPackage": "com.example.app" }          // optional; defaults to bundleId
  },
  "environments": {                                             // non-overlapping Metro port ranges
    "development": { "envFile": ".env.development", "portRange": [8100, 8199] },
    "staging":     { "portRange": [8200, 8299] },
    "preprod":     { "portRange": [8300, 8399] },
    "production":  { "portRange": [8400, 8499] }
  },
  // Everything below is optional.
  "framework": "expo",                                          // or "react-native" for bare RN (no dev client)
  "lanes": {                                                    // fixed device pools for `lane up`, in preference order
    "iosSimulators": ["iPhone 17 (simfleet 1)", "iPhone 17 (simfleet 2)"],
    "iosStockSimulators": ["iPhone 17 (simfleet stock 1)"],     // `--stock`
    "iosTabletSimulators": ["iPad Air 11 (simfleet stock 1)"],  // `--tablet`, always stock
    "androidAvds": ["Pixel_8_API_35"],
    "androidStockAvds": ["Pixel_8_API_35_Stock"],
    "androidTabletAvds": ["Pixel_Tablet_API_35_Stock"]
  },
  "nativeAuth": { "provider": "your-auth-provider", "allowedAppIdentifiers": ["com.example.app.dev", "com.example.app"] },
  "simslimProfile": ".simslim/profile.json",
  "autoSlim": true,
  "stateDirectoryName": "My App Sim Fleet",                     // old state folder, merged once at start
  "cacheDirectoryName": "My App Sim Fleet",                     // ~/Library/Caches/<name>/native
  "appProcessNames": ["MyApp"],
  "metro": {                                                    // {environment} {mode} {port} templates
    "env": { "APP_ENV": "{environment}" },
    "modeEnv": { "debug": { "APP_VARIANT": "dev" }, "release": { "APP_VARIANT": "prod" } }
  },
  "release": { "entryFile": "index.ts" },
  "nativeFingerprint": { "localNativeDirectories": ["vendor/sdk/ios"], "localNativeFiles": [] },
  "worktrees": {
    "baseRef": "origin/main",
    "overlayFiles": ["metro.config.js"],
    "sharedPaths": [".sim-fleet", "node_modules"],
    "skills": [".claude/skills/simfleet"]
  },
  "android": { "avdslimArgs": ["--keep=com.google.android.apps.maps"] }
}
```

### One iOS projects

One builds a simulator app with embedded code. In the project config above, set
`framework` to `one`, and set both `nativeShells` entries with an empty `scheme`:

```json
{
  "framework": "one",
  "nativeShells": {
    "debug": { "appName": "My App", "bundleId": "com.example.app", "scheme": "" },
    "release": { "appName": "My App", "bundleId": "com.example.app", "scheme": "" }
  }
}
```

`appName` identifies the `.app` directory under `.one/native/ios-simulator`. Keep the required
`environments` port ranges in the config. One has no Metro, so those ranges are unused.
Start an iOS lane with `simfleet lane up ios`, then run
`simfleet native ensure <worktreePath> <udid> debug` with the lane's worktree, simulator UDID and mode.
One always rebuilds with `bun run build:ios` using the lane's environment and installs the app.
Rerun it after source changes or a SimFleet server restart. The server tracks the installed build in memory. Run
`simfleet lane launch --wait` to wait for `simctl launch` to succeed. This is an iOS-only flow
and does not start Metro or wait for a JavaScript bundle.

For cached native builds, only `projectName`, `nativeAuth`, and `nativeShells` from the simfleet config feed the native fingerprint, so changing ports,
Metro env, or worktree settings never invalidates cached builds.

### Native build cache

Add simfleet to the app and point Expo's build cache at it:

```bash
bun add -d simfleet
```

```js
// app.config.js
module.exports = {
  expo: {
    experiments: {
      buildCacheProvider: { plugin: require.resolve("simfleet/build-cache") },
    },
  },
};
```

### Identity model

Bundle identifiers are stable native identities, never worktree identities. Isolation comes from one
device per lane. Metro-backed lanes also have one leased port, and select environments at runtime.
One embeds JavaScript using the lane's environment at build time. Android lanes are debug-only and reach Metro through
`adb reverse`.

## Environment variables

| Variable | Default | Purpose |
| --- | --- | --- |
| `SIM_FLEET_UI_PORT` | `8790` | Dashboard and API port (always bound to 127.0.0.1) |
| `SIM_FLEET_URL` | `http://127.0.0.1:8790` | Where the CLI, tray, and dashboard dev server find the API |
| `SIM_FLEET_PROJECT_ROOT` | nearest `.sim-fleet` | Primary project |
| `SIM_FLEET_PROJECT_ROOTS` | empty | Additional trusted checkout paths separated by colons |
| `SIM_FLEET_STATE_DIR` | `~/Library/Application Support/simfleet` | Server state folder; a server with its own folder leaves alone devices it did not boot |
| `SIM_FLEET_TRAY` | `1` | `0` disables the menu-bar icon |
| `SIM_FLEET_AUTO_SLIM` | `1` | `0` disables auto-slim |
| `SIM_FLEET_ANDROID_RAM_MB` | `2048` | Guest RAM for emulator boots (unless `avdslimArgs` sets `--ram=`) |
| `SIM_FLEET_METRO_WORKERS` | `1` | Metro `--max-workers` per lane |
| `SIM_FLEET_MIN_FREE_GB` | `15` | Free-space floor for `lane up` and `native ensure`; `0` disables |
| `SIM_FLEET_NATIVE_CACHE_MAX_GB` | `20` | Size cap for the native build cache; each publish evicts the least recently used builds above it; `0` disables |
| `AVDSLIM_BIN`, `ANDROID_HOME` | `PATH`, `~/Library/Android/sdk` | Android tool locations |
| `SCRCPY_SERVER_PATH`, `SCRCPY_SERVER_VERSION` | Homebrew scrcpy | scrcpy device server for live Android video |

## Security

The server binds to `127.0.0.1` only and has no authentication: anything running as your user can drive
your devices through it, exactly as it could with `xcrun simctl` or `adb`. Do not expose the port on a
network. See [SECURITY.md](SECURITY.md) to report a vulnerability.

## Development

```bash
git clone https://github.com/entropyconquers/simfleet && cd simfleet
bun install
bun run check                  # typecheck, tests, dashboard build
cd dashboard && bun run dev    # hot-reloading dashboard, proxied to a running `simfleet serve`
```

A git checkout builds the dashboard automatically on the first `simfleet serve`. The documentation site
lives in [`docs/`](docs) (Next.js + [unmint](https://github.com/gregce/unmint)); run `bun install && bun run dev`
there to preview it. See
[CONTRIBUTING.md](CONTRIBUTING.md) for the project layout and conventions.

## Acknowledgements

simfleet builds on [SimSlim](https://github.com/MobAI-App/simslim),
[Baguette](https://github.com/tddworks/baguette), [avdslim](https://github.com/kdbhalala/avdslim), and
[scrcpy](https://github.com/Genymobile/scrcpy). It invokes them as separate programs and does not
bundle their code.

## License

[MIT](LICENSE) © 2026 Vishesh Raheja
