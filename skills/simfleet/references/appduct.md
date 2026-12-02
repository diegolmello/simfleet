# Appduct on a lane device

Appduct exposes tools the app registers in JS through the `appduct_*` MCP tools. Debug builds only;
the tools live in the JS bundle.

## Session lifecycle

- **One session per app.** A new link suspends the session the app held before. Every app relaunch
  (`lane launch`, a crash, a reinstall) suspends it too.
- **Connect after the bundle.** The app claims a link only once JS has loaded: the lane log
  (`simfleet lane log <lane-id>`) shows a finished `BUNDLE  ./index.js` line with no percentage.
  A link delivered earlier stays unclaimed until `appduct_wait_for_session` times out.
- **Reconnect after each relaunch**: `appduct_connect {target: "ios-sim" | "android", device: <udid|serial>}`
  (Android also needs `appId`), then `appduct_wait_for_session` with that `sessionId`. Use the alias it
  returns from then on.
- **When the app already held an active session, the first replacing link can go unclaimed** while the
  next one is claimed at once. On a `wait_for_session` timeout with the bundle loaded, connect again.
- **iOS can hold a link behind the app's "Open in …?" confirmation alert** until Open is tapped. Accept it
  once (`agent-device alert accept`) and wait, since each new link queues another alert. On iPhone Duo,
  `simfleet sim tap` does not land.
- Pass `selector` on every `appduct_list_tools` / `appduct_call_tool`; aliases accumulate
  (`iphone`, `iphone-2`, ...) and the default picks whichever is sole.
- Run `appduct_call_tool` calls one at a time, after `wait_for_session` has resolved.

## Wait for app state, not time

When the app registers a tool that resolves once it reaches a state (connected, data synced, a given
screen), call it after a launch or login in place of sleeps or screenshot polling.
