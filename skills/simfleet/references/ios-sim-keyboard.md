# iOS simulator software keyboard (Xcode 27)

Xcode 27 replaced Simulator.app with Device Hub, so a missing `Developer/Applications/Simulator.app` is expected, never a blocker. Simulators run headless (simfleet uses `baguette`).

Symptom: a focused text field shows a cursor but no software keyboard (Safari too); composer only moves for its toolbar. Cause: HID key events (`baguette type/key`, `simfleet sim type`) mark a hardware keyboard as seen (`HardwareKeyboardLastSeen = 1`) and iOS minimizes the software keyboard.

Fix, on the lane device only:
1. `xcrun simctl spawn <udid> defaults write com.apple.keyboard.preferences AutomaticMinimizationEnabled -bool NO` (domain is `com.apple.keyboard.preferences`, NOT `com.apple.Preferences`)
2. `baguette heal --udid <udid>` (restarts SpringBoard), relaunch the app
3. Type by tapping on-screen keys; any HID key event re-hides the keyboard. Dismiss by tapping the message list (a downward drag doesn't dismiss).

`baguette key` has no Eject code. Private alternative: `-[SimDevice setHardwareKeyboardEnabled:keyboardType:error:]`.
