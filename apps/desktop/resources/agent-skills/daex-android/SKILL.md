---
name: daex-android
description: "Android app emulator (`daex android`): find/create lane emulator, boot, build/install Gradle or APK, drive by element query, logcat, screenshots, recordings, proof, foldables, Compose previews, instrumentation tests, Android SDK setup."
---

# DAEX Android development

Always invoke `"$DAEX_CLI_PATH"` without `--socket`. Use only the lane's device. Never run a raw emulator, `avdmanager`, `adb kill-server`, `adb emu kill` or `adb reboot`. Scope read-only adb checks with `-s <serial>`. Use DAEX for input, lifecycle and proof. Never restart adb. Ask the person to resolve unauthorized devices. Never make a cloud computer.

```bash
A="$DAEX_CLI_PATH"
"$A" android status --text
```

In PowerShell, use `& "$env:DAEX_CLI_PATH"` for every command. Build only when ready.

```powershell
& "$env:DAEX_CLI_PATH" android status --text
& "$env:DAEX_CLI_PATH" android launch --gradle --text
```

- Missing SDK or tools? Read `android sdk status` and report it. Only the user may accept licences, choose folders, install or cancel through Settings.
- If no device, check `android devices --profiles` and use `android device-create --profile medium_phone` or `device-attach --avd <name>` for an available device. Use `device-detach` to detach.
- When off use `android start`. Respect memory and disk refusals. Never delete files or caches to make room or use force for disk space. Stop only your own unused emulator with `android stop`. Ask before `start --force`. For disk growth, remote machines or a second device read `references/guide.md` first.
- One agent drives. When sharing, coordinate `android lease --wait 300 --holder "<name>"`, renew and release by token. For a personal step use `android handoff --reason "…"`. On `human_hold_active` never retry or switch routes. Run `ui wait --text`, then observe again.

## Build and verify

```bash
"$A" android launch --gradle --text
"$A" android snapshot --text
# daex android do "<goal>" — see references/guide.md
# Guarded batch and snapshot --diff in references/guide.md
"$A" android tap-element --label "Sign in" --text
"$A" android fill-element --identifier email --value ada@example.com --text
"$A" android wait-for-element --label Welcome --text
```

Use `install --apk <lane-path>`, `launch --package <name>`, `relaunch`, `foreground`, `app-state`, `apps`, `open-url`, `terminate` or `uninstall`. Prefer fresh `--ref`, `--identifier`, `--label` or `--text "…"`. Points are device pixels. Use `inspect`, `tap`, `swipe`, `type`, `button back` and `key tab`. Verify each change. A sent tap proves only delivery.

For gameplay, animation or timing checks, use `android record-start --plain` and verify the saved duration. The default demo can speed up small movements.

Use `android frame` for scratch. Dismiss distractions only with controls that hide them. Never accept, upgrade, start a trial or delete to stage proof. Read **daex-proof-artifacts** before showing people `screenshot --caption "…"`, `record-start --label "…"` or `proof-bundle --caption "…" --package <name>`. Verify the final screen before `record-stop`. Stop only devices you started that no chat, viewer or recording still uses. See `references/guide.md` for logcat, tests, Compose previews, foldables, device sharing and errors.
