---
name: daex-apple
description: "Run, preview, test, install on an iPhone, share or ship an iOS, SwiftUI or Expo app: start with `daex apple plan <intent> --text`, never raw xcodebuild/simctl or a generic run skill. Simulator on Mac or DAEX Cloud iPhone (even Windows/Linux). Find/create lane device, stream, drive by element query, screenshots, recordings, proof, SwiftUI previews."
---

# DAEX Apple development

Always invoke `"$DAEX_CLI_PATH"` (PowerShell: `& "$env:DAEX_CLI_PATH"`, no `--socket`). Never open/script Simulator.app, use `--foreground`/`--window`, or capture via `simctl`.

**Choose the computer once.** “Run the simulator on my Mac Studio” means use that trusted Mac. If it matches one entry in `daex devices --kind ios --text`, run `daex devices use "ios@Mac Studio"` for ongoing work, or pass `--machine "Mac Studio"` on one action. Respect explicit picks and reuse valid choices for builds, tests, restarts and helpers. See **daex-computer-use** `references/other-machines.md`.

**Plan.** Inspect `apple plan <preview|test|my-iphone|share|ship> --text` unless they already said how they get builds (below). Follow ready steps. For an unresolved choice, Ask me or required approval, add `--ask` once. Never duplicate a card. For several apps choose `--path apps/ios` from the task, one app at a time. Pass `--device-type` only for a requested model. Answer cost/setup questions without paths or device IDs.

On exit 3 check `answerWait.state`. While `waiting`, continue other work until the answer arrives. Closing approves nothing new and keeps any valid prior pick. After **No**, stop iPhone work until an explicit retry or new choice. If the pick can't do the job, use `devices ask ios --change --why "<reason>"`.

**Busy computer.** A read-only `wait` starts no watcher. Follow the plan's wait instruction. On `cooling` or `device_pick_cooling`, tell the person once you'll wait and can show alternatives on request. Continue other work until DAEX wakes the chat. Don't poll or switch. Only on request, show alternatives with `devices ask ios --change --why "The selected computer is busy"`.

## Golden Loop
1. **Plan & launch** (`apple plan preview --text` → run returned steps with its workspace/device/machine flags; `apple launch --follow --open-drawer` for native, **daex-expo** `expo preview` for Expo Go, `apple scaffold --template swiftui MyApp` for new apps, `apple test` for XCTest).
2. **Observe fast & verify context** (`apple snapshot --no-screenshot` for ~7.5 ms AX-only tree, or `--diff` / `--screenshot`; inspect `webDiagnostics` for Safari).
3. **Act or batch** (`tap-element`, `fill-element`, `scroll-to --max-steps`, unified `batch` incl. multi-point `drag`/`touchPath`, or multi-step local `do "<clauses>"`).
4. **Settle & verify** (`apple settle`, `apple watch`, `wait-for-element`, `assert-visible`, `foreground`, `effect:` — sent input alone proves nothing).
5. **Proof & cleanup** (verify screen first; `apple proof --caption`, `apple screenshot --caption`, `record-start` / `record-stop --keep`; `--plain` for gameplay/animation timing; run `apple stop --machine cloud` when done or between edits).

```bash
A="$DAEX_CLI_PATH"
"$A" apple plan preview --text                                        # run the returned launch steps before snapshot
"$A" apple snapshot --no-screenshot --text                            # fast AX-only; --screenshot or frame for pixels
"$A" apple tap-element --label "Sign in" --text
"$A" apple fill-element --identifier email-field --value ada@example.com --text
"$A" apple settle --quiet-ms 300 --text && "$A" apple foreground --text
```

**How the person gets a build** (also in passing, or for DAEX itself):
- **They ask in general** ("how can I test this?", "put it on my phone"): run `apple plan my-iphone --change --text` (no `--ask`; `--change` lists all, even with a saved one) and offer every option it lists in plain words, never from memory. Build nothing yet.
- **They name a way, said once how they want builds, or always take one way in this chat:** do that again. Post no card, ask nothing, and say in one line what you did. Link: `apple share --dry-run --text`, then `apple share --text` (same link; `--cloud` with no Mac; also `apple share crashes`, `apple share revoke --dry-run`). Cable: `apple run --on my-iphone`. Expo Go: `expo preview --phone`. Stream: `apple launch --watch-on-phone`. Only TestFlight has a card: `apple plan ship --ask`, with Send for each upload.
- **Always ask:** an App Store release, a purchase, a new sign-in. A new dry-run warning they have not seen: tell them first.
- **Your own testing** uses `preview`/`test` and never asks this.

For personal steps run `ui handoff apple --reason "…"`; on `human_hold_active` run `ui wait`, then re-observe (never bypass). **Devices & distribution:** `apple devices --physical` & `apple run --on my-iphone` require a trusted phone; `expo preview --phone` posts a mobile card (keep the link out of chat); TestFlight (**daex-asc**) uses `apple release --upload` or `apple release --machine cloud --upload` (default vault team). Check `cloud status` for live rates/limits (**daex-proof-artifacts** for proof rules).

## Read on demand (`references/`)

| Topic | File |
|---|---|
| `apple plan` rules, standalone folders, physical iPhone, AppDrop `share`, TestFlight `release` | `references/planning-and-distribution.md` |
| Launch/stop, `snapshot --no-screenshot`/`webDiagnostics`, `settle`/`watch`, `scroll-to`, controls, handoffs | `references/targeting-and-safety.md` |
| Unified `batch` (steps & multi-point `drag`/`touchPath`), compact `--diff`/`--full`, multi-step `do`, `--plain` | `references/batch-and-speed.md` |
| Cloud iPhone abilities, tunnels, spend discipline, saved states, cloud release | `references/cloud-iphone.md` |
| Extra devices/runtimes/leases · Element edge cases & App Switcher · Proof & recording | `references/devices-and-runtimes.md`, `driving-details.md`, `recording-and-proof-details.md` |
| iPad windows · Rotation/Duo/3D renders · `apple test` · Settings/logs/stream · Error codes | `references/ipad-windows.md`, `rotation-fold-and-render.md`, `tests.md`, `device-settings-and-logs.md`, `troubleshooting.md` |
