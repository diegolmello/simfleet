# Appduct on a lane device

Appduct exposes tools the app registers in JS (`get_app_state`, `login_with_token`, `open_room`, ...)
through the `appduct_*` MCP tools. Debug builds only; the tools live in the JS bundle.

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
- **iOS can hold a link behind the "Open in “Rocket.Chat”?" alert** until Open is tapped. `rc-login`
  accepts it once per link; by hand, accept it once (`agent-device alert accept`) and wait, since each new link
  queues another alert. On iPhone Duo, `simfleet sim tap` does not land.
- Pass `selector` on every `appduct_list_tools` / `appduct_call_tool`; aliases accumulate
  (`iphone`, `iphone-2`, ...) and the default picks whichever is sole.
- Run `appduct_call_tool` calls one at a time, after `wait_for_session` has resolved.

## Log in as setup

`rc-login <open|e2e_admin> <udid|serial> [alias]` mints the token and calls `login_with_token`; the
token stays inside the script. When the alias is missing or suspended it connects a new session and
prints `appduct session: <alias>`: use that alias afterwards. It prints `logged in:` or
`already logged in:`, so running it again is safe; a stale stored session or another User is replaced.

## Wait for app state, not time

`get_app_state` takes `until: "connected" | "rooms_synced" | "route"` (with `screen`) and returns once the app reaches
that state. Use it after a launch or login in place of sleeps or screenshot polling.
