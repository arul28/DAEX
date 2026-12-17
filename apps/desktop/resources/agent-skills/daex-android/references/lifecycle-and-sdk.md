# Emulator lifecycle, SDK, installs, leases & multi-device (`daex android`)

## 1. Start here (`android status`)

```bash
"$DAEX_CLI_PATH" android status --text
```

- **`sdk: not found` / tool missing:** run `android sdk status --text` (also `android sdk licenses --text`) and report to the user. Only the user can accept Google licences, pick folders, install, or cancel (`sdk install|use|cancel` refuse terminals) via the Android tool setup card or Settings › Android devices.
- **`state: none`:** create a lane AVD (`android devices --profiles --text`, then `android device-create --profile medium_phone --text`) or attach an unused user AVD (`android device-attach --avd <name>`). Detach with `android device-detach`.
- **`state: off`:** `android start --text` (~20 s; first boot ~1 min).
  - `ANDROID_LOW_MEMORY`: each emulator uses 5–9 GB. Stop an unused emulator (`android stop`) or tell the user; ask before `android start --force`.
  - `ANDROID_LOW_DISK`: first boot needs ~7 GB free. On DAEX Cloud, DAEX grows disk automatically (and continues your chat after restart) — if it couldn't, run `daex cloud resize --free 8 --reason "Android emulator first boot"` (no approval needed up to size max). Elsewhere ask the user to free space. Never delete project files/caches, and `--force` won't help.
- **`state: booted`:** ready to drive. Idle emulators started by DAEX power off after 20 min (`keep-running on` keeps it up; `off` when done; `device-cleanup --dry-run` / `--power-off-idle`).

## 2. Building, installing & app lifecycle

```bash
A="$DAEX_CLI_PATH"
"$A" android launch --gradle --text                           # --module app --variant debug (sets JAVA_HOME/ANDROID_HOME)
"$A" android install --gradle --text                          # build + install only
"$A" android install --apk app/build/outputs/apk/debug/app-debug.apk --text   # must be inside lane worktree
"$A" android launch --package com.example.app --activity .MainActivity --extra user=ada --extra count=3 --text
"$A" android relaunch --package com.example.app --text        # --extra-string k=v keeps string; --launch-arg / -- <am words>
"$A" android app-state com.example.app --text                 # installed/running/front/pid/version
"$A" android foreground --package com.example.app --wait 10 --text
"$A" android terminate --package com.example.app --text       # or: uninstall --package <name>
"$A" android apps --text
"$A" android open-url "myapp://item/42" --text                # http(s) skips Chrome first-run once per boot
"$A" android show --text
```

Always prefer `--gradle` over `./gradlew` in your shell (your shell may lack `JAVA_HOME`/`ANDROID_HOME`). On an attached user AVD, `uninstall` only removes apps DAEX installed.

## 3. Leases, human handoffs, extra devices & remote machines

- **Sharing one emulator:** one agent should drive; when sharing, take an advisory lease:
  ```bash
  "$A" android lease --wait 300 --holder "<your-name>" --text   # prints token
  "$A" android lease renew --token <t> --text
  "$A" android lease release --token <t> --text
  ```
- **Human handoff & holds:** hand over CAPTCHAs/Google sign-in with `"$A" android handoff --reason "Solve the CAPTCHA" --text` (`--no-wait` returns immediately). On `human_hold_active` (person clicked **Take over**), never retry — run `"$A" ui wait --text`, then re-snapshot.
- **Extra devices (up to 2 beside lane device, 2–5 GB RAM each):**
  ```bash
  "$A" android device-create --extra --catalog pixel-tablet --text
  "$A" android launch --gradle --device <avd> --text
  "$A" android device-promote --device <avd> --text             # required before snapshot/tap/screenshot
  "$A" android device-detach --device <avd> --text              # deletes the extra AVD
  ```
  `device-promote` refuses (`ANDROID_LANE_DEVICE_BUSY`) while recording, streaming, testing, installing, or leased — wait, never force.
- **Another machine:** `daex devices --kind android --text`, then `daex devices use "android@<machine>"` (or `--machine <name>`). `--gradle`/`preview`/`test` sync uncommitted changes first (gitignored APKs don't travel — use `--gradle`). See **daex-computer-use** `references/other-machines.md`.
