---
name: daex-android
description: "Android app emulator (`daex android`): find/create lane emulator, boot, build/install Gradle or APK, drive by element query, logcat, screenshots, recordings, proof, foldables, Compose previews, instrumentation tests, Android SDK setup."
---

# DAEX Android development

Always invoke `"$DAEX_CLI_PATH"` (PowerShell: `& "$env:DAEX_CLI_PATH"`, no `--socket`) on this lane's device only. Never run raw `emulator`, `avdmanager`, `adb kill-server`, `adb emu kill`, or `adb reboot` (read-only `adb -s <serial>` is fine). Never restart adb, accept SDK licences, delete files/caches for disk space, force disk checks, or create a cloud computer. Ask the user to resolve unauthorized devices or before `start --force`.

**Where it runs** — “Run Android on my Windows PC” means `daex devices use "android@Windows PC"` for a unique trusted match, or `--machine "Windows PC"` for one command. Reuse valid picks across builds, tests and helpers. Let DAEX ask once for ambiguity, Ask me or required approval. Continue other work while pending. Closing keeps an existing valid choice. After No, wait for a retry or new choice through DAEX. On `device_pick_cooling`, tell them once you'll wait and resume there when DAEX wakes the chat. If the computer can't do the job, use `daex devices ask android --change --why "<reason>"`. Never switch just because it's busy.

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
