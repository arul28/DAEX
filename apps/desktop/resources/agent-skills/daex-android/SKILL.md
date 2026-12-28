---
name: daex-android
description: "Android app emulator (`daex android`): find/create lane emulator, boot, build/install Gradle or APK, drive by element query, logcat, screenshots, recordings, proof, foldables, Compose previews, instrumentation tests, Android SDK setup."
---

# DAEX Android development

Always invoke `"$DAEX_CLI_PATH"` (PowerShell: `& "$env:DAEX_CLI_PATH"`, no `--socket`) on this lane's device only. Never run raw `emulator`, `avdmanager`, `adb kill-server`, `adb emu kill`, or `adb reboot` (read-only `adb -s <serial>` is fine). Never restart adb, accept SDK licences, delete files/caches for disk space, force disk checks, or create a cloud computer. Ask the user to resolve unauthorized devices or before `start --force`.

**Where it runs:** DAEX asks the person itself on one card ("Where should Android work run?") when there is a choice, and their pick covers every build, run and test, helpers included. Just run the command. While the card is open, leave Android work alone and carry on with the rest; the answer reaches you by itself. If the picked place can't do the job: `devices ask android --change --why "<reason>"`. On `device_pick_cooling`, tell the person once that you’ll wait for their computer to have room and offer to show alternatives if requested. Keep working on other tasks until DAEX wakes the chat. Don’t poll or reopen the card unless they ask to switch.

## Golden Loop
1. **Check & boot** (`status` → missing SDK: report `sdk status`; `none`: `device-create --profile medium_phone` or `device-attach`; `off`: `start`; then `launch --gradle` or `install --apk`).
2. **Observe fast & verify context** (`snapshot --no-screenshot` or `--diff` — `frameSeq`-cached; fresh `--ref`, `--identifier`, `--label`, or `--text`/`--text-match`; points are device pixels).
3. **Act or batch** (`tap-element`, `fill-element`, `scroll-to --direction`, `touch-path`, unified `batch`, or multi-step local `do "<clauses>"`).
4. **Settle & verify** (`android settle`, `wait-for-element`, `assert-visible`, `foreground`, `app-state`, `effect:` — sent input proves only delivery).
5. **Proof & cleanup** (`android frame` or `screenshot --out <path>` without `--caption` = scratch; `screenshot --caption "…"`, `record-start --label` / `record-stop`, `proof-bundle`; `--plain` for gameplay/animation timing; stop only your unused emulator).

```bash
A="$DAEX_CLI_PATH"
"$A" android status --text && "$A" android launch --gradle --text
"$A" android snapshot --no-screenshot --text
"$A" android tap-element --label "Sign in" --text
"$A" android fill-element --identifier email --value ada@example.com --text
"$A" android settle --quiet-ms 300 --text
```

One agent drives; when sharing coordinate with `android lease --wait 300 --holder "<name>"`. Hand off CAPTCHAs/logins via `android handoff --reason "…"`; on `human_hold_active` run `ui wait --text`, then re-snapshot (never retry or switch routes). Clear distractions with dismiss controls only before filing proof (**daex-proof-artifacts**).

## Read on demand (`references/`)

| Topic | File |
|---|---|
| `status` states, SDK rules, `device-create`/`start`/`stop`, `--gradle`/`--apk`, extra devices, leases, handoffs, remote machines | `references/lifecycle-and-sdk.md` |
| `snapshot --no-screenshot`, `frame`, `settle`, `touch-path`, `scroll-to --direction`, `type --allow-unfocused`, `inspect`, `log`, `settings` | `references/targeting-and-gestures.md` |
| Unified `batch` (steps & multi-point `touchPath`), compact `--diff`/`--full`, multi-step local `do`, `--plain` | `references/batch-and-speed.md` |
| Scratch vs proof (`--out` vs `--caption`), auto-recording, foldables, Compose previews, `test`, error codes | `references/proof-and-troubleshooting.md` |
