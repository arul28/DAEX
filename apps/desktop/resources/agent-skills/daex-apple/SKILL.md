---
name: daex-apple
description: "Run, preview, test, install on an iPhone, share or ship an iOS, SwiftUI or Expo app: start with `daex apple plan <intent> --ask`, never raw xcodebuild/simctl or a generic run skill. Simulator on Mac or DAEX Cloud iPhone (even Windows/Linux). Find/create lane device, stream, drive by element query, screenshots, recordings, proof, SwiftUI previews."
---

# DAEX Apple development

Always invoke `"$DAEX_CLI_PATH"` (PowerShell: `& "$env:DAEX_CLI_PATH"`, no `--socket`). Start with `apple plan <preview|test|my-iphone|share|ship> --ask` before choosing a machine, starting a device, spending credits, or distributing, unless they already said how they get builds (below). Omit `--ask` for cost/setup questions and answer in plain words without paths or device IDs. Never open/script Simulator.app, use `--foreground`/`--window`, or capture via `simctl`. Never pick for the user or open a second plan card — a plan-card pick IS approval (don't ask again); on exit 3, check `answerWait.state`. For `"cooling"` or `device_pick_cooling`, follow the busy-computer rule below. `"waiting"` means leave the iPhone work, carry on with the rest of the task, and end with "Waiting for your answer below." when nothing else is left (the answer reaches you by itself); `"closed"` means it was closed unanswered, which is not a No — ask in one line of your reply. Their pick of where iPhone work runs covers every build, run and test, restarts and helpers: use it. If it can't do the job, `devices ask ios --change --why "<reason>"`. Several apps in the repo: `plan` lists them and posts no card. **You** choose from your task with `--path apps/ios` (both apps = one plan each, one at a time); never ask the person which app. Never pass `--device-type` unless the user asked for a model: a plan card may ask it once per project.

**Busy saved computer.** Tell the person once that you’ll wait for their computer to have room and continue automatically. Offer to show other places if they want. Keep working on anything else. DAEX wakes the chat when ready. Don’t poll, change targets or reopen the card. Only if the person asks to switch, run `devices ask ios --change --why "The selected computer is busy"`.

## Golden Loop
1. **Plan & launch** (`apple plan preview --ask` → run returned steps with its workspace/device/machine flags; `apple launch --follow --open-drawer` for native, **daex-expo** `expo preview` for Expo Go, `apple scaffold --template swiftui MyApp` for new apps, `apple test` for XCTest).
2. **Observe fast & verify context** (`apple snapshot --no-screenshot` for ~7.5 ms AX-only tree, or `--diff` / `--screenshot`; inspect `webDiagnostics` for Safari).
3. **Act or batch** (`tap-element`, `fill-element`, `scroll-to --max-steps`, unified `batch` incl. multi-point `drag`/`touchPath`, or multi-step local `do "<clauses>"`).
4. **Settle & verify** (`apple settle`, `apple watch`, `wait-for-element`, `assert-visible`, `foreground`, `effect:` — sent input alone proves nothing).
5. **Proof & cleanup** (verify screen first; `apple proof --caption`, `apple screenshot --caption`, `record-start` / `record-stop --keep`; `--plain` for gameplay/animation timing; run `apple stop --machine cloud` when done or between edits).

```bash
A="$DAEX_CLI_PATH"
"$A" apple plan preview --ask --text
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
