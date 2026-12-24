# DAEX Android Development — topic index

DAEX was called ADE (`ade …` still works). Always call `"$DAEX_CLI_PATH"` (PowerShell: `& "$env:DAEX_CLI_PATH"`), never a bare `daex` and never `--socket`. Read only the topic playbook you need (or `daex skill show daex-android references/<file>`):

| Topic | Playbook |
|---|---|
| `status` states, SDK setup, `device-create`/`start`/`stop`, low memory/disk, Gradle/APK installs, extra devices, leases, handoffs, remote machines | `references/lifecycle-and-sdk.md` |
| `snapshot`, element queries (`--ref`/`--identifier`/`--label`/`--text`/`--text-match`), `scroll-to`, gestures, `inspect`, `log`, device settings, split windows | `references/targeting-and-gestures.md` |
| Guarded `android batch` (1–32 steps / 64 drags), `snapshot --diff`, Reflex `android do`, `--plain` timing checks | `references/batch-and-speed.md` |
| Scratch vs proof (`--out` without `--caption`), auto-recording, `proof-bundle`, Play shots, foldables, Compose previews, instrumentation tests, error codes | `references/proof-and-troubleshooting.md` |
