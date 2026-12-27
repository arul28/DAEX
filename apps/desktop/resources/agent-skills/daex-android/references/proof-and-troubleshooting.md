# Proof, foldables, Compose previews, tests & error codes (`daex android`)

## 1. Scratch captures, proof & auto-recording

Read **daex-proof-artifacts** before filing anything a person will see. Clear unrelated banners, toasts, and popups with dismiss controls only. Never capture with `adb exec-out screencap` or `adb shell screenrecord` (unowned files).

```bash
A="$DAEX_CLI_PATH"
# Scratch (not filed in proof drawer)
"$A" android frame --text                                     # quick JPEG/PNG; add --out shot.png for lossless PNG
"$A" android screenshot --out shot.png --text                 # --out without --caption = scratch!
"$A" android screenshot --no-proof --out shot.png --text

# Filed proof (prints cite:)
"$A" android screenshot --caption "Checkout screen ready" --text
"$A" android record-start --label "Sign-in flow" --text       # --plain for real-time; --zoom follows taps
"$A" android record-stop --text                               # --discard drops the clip
"$A" android proof-bundle --caption "Crash repro" --package com.example.app --text  # shot + elements + log + meta
"$A" android play-store-shots --text                          # Play-compliant PNGs (foldable: cover + inner)
```

- **Auto-recording:** Agent inputs auto-start a demo recording that stops when your turn ends (or after 2 min of **inactivity** — checks the activity timestamp, not screen motion, so check saved duration when recording long animations; max 300 s) and files a < 10 MB demo (tap rings, typed-text badges excluding passwords, `daex proof step` chapters). Disable for one command with `--no-record` or for the lane with `android auto-record off` (`on`, `status`).
- Confirm the final state before `record-stop`.

## 2. Foldables, Compose previews & instrumentation tests

- **Foldables** (Pixel Fold / Galaxy Z Fold from `android devices --profiles`):
  ```bash
  "$A" android fold half --text                               # open, closed, half, or --angle 0-180
  "$A" android posture --text                                 # re-read if fold reported `settled: no`
  ```
  Always take a fresh `snapshot` after folding (screen size and elements change).
- **Compose `@Preview` rendering (no emulator needed):** fastest way to verify Compose UI changes before launching:
  ```bash
  "$A" android preview list --module app --text               # --module is folder (e.g. app, feature/home), not repo root
  "$A" android preview --module app --text                    # renders up to 24 PNGs (filed as proof), or --fqn <name>
  ```
  Requires Google's Android CLI (`ANDROID_TOOL_MISSING` → ask user to install via the setup card).
- **Instrumentation tests:** `"$A" android test --text` (`--class com.example.LoginTest`, `--method signIn`); exits 1 on failure.

## 3. Error codes

| Code | What to do |
|---|---|
| `ANDROID_NOT_RUNNING` | `android start`, or `device-create` when lane has none. |
| `ANDROID_ADB_UNAUTHORIZED` | Never run `adb kill-server` or `--restart-adb`. Ask user to press **Restart adb and start** in Android pane (or cold boot AVD if already restarted). |
| `ANDROID_ELEMENT_NOT_FOUND` | `android snapshot --text`, then re-target. |
| `ANDROID_WAIT_TIMEOUT` | Check screen; raise `--timeout-ms`. |
| `ANDROID_BUILD_FAILED` | Read Gradle output. Missing JDK → ask user to install Android Studio or JDK 17+. |
| `ANDROID_INSTALL_FAILED` | Read adb error; signature conflict needs `uninstall` first. |
| `ANDROID_PACKAGE_NOT_ADE_INSTALLED` | User's AVD and app not installed by DAEX — leave it alone. |
| `ANDROID_AVD_HELD_BY_OTHER_LANE` | Pick another AVD or `device-create`. |
| `ANDROID_EXTRA_DEVICE_LIMIT` | Lane holds 2 extras — `device-detach --device <avd>` or `device-promote`. |
| `ANDROID_LANE_DEVICE_BUSY` | Device is recording, streaming, testing, installing, or leased — wait, then retry. |
| `ANDROID_DEVICE_IS_EXTRA` | Promote first with `device-promote --device <avd>`. |
| `ANDROID_SDK_NOT_FOUND` | Run `android sdk status`, then ask user to set up SDK. |
| `ANDROID_NO_ACCELERATION` | Cloud box lacks virtualization — use an emulator on an own computer that fits, else a lane on a full computer (**daex-cloud**, end of the file). Elsewhere enable KVM/WHPX. |
