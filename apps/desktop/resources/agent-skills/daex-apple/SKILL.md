---
name: daex-apple
description: "Run, preview, test, install on an iPhone, share or ship an iOS, SwiftUI or Expo app: start with `daex apple plan <intent> --ask`, never raw xcodebuild/simctl or a generic run skill. Simulator on Mac or DAEX Cloud iPhone (even Windows/Linux). Find/create lane device, stream, drive by element query, screenshots, recordings, proof, SwiftUI previews."
---

# DAEX Apple development

Always invoke `"$DAEX_CLI_PATH"` (PowerShell: `& "$env:DAEX_CLI_PATH"`, no `--socket`). Start with `apple plan <preview|test|my-iphone|share|ship> --ask` before choosing a machine, starting a device, spending credits, or distributing (omit `--ask` for cost/setup questions and answer in plain words without paths or device IDs). Never open/script Simulator.app, use `--foreground`/`--window`, or capture via `simctl`. Never pick for the user or open a second plan card — a plan-card pick IS approval (don't ask again); exit 3 (`waiting`) means end with "Waiting for your answer below."

## Golden Loop
1. **Plan & launch** (`apple plan preview --ask` → run returned steps with its workspace/device/machine flags; `apple launch --follow --open-drawer` for native, **daex-expo** `expo preview` for Expo Go, `apple scaffold --template swiftui MyApp` for new apps, `apple test` for XCTest).
2. **Observe & verify context** (`apple snapshot` — check element labels/identifiers and `webDiagnostics` for Safari).
3. **Act or batch** (`tap-element`, `fill-element`, `scroll-to --max-steps`, `batch` incl. multi-point `drag`, or `do "<goal>"`).
4. **Wait & verify** (`wait-for-element`, `assert-visible`, `foreground`, `effect:` — sent input alone proves nothing).
5. **Proof & cleanup** (verify screen first; `apple proof --caption`, `apple screenshot --caption`, `record-start` / `record-stop --keep`; `--plain` for gameplay/animation timing; run `apple stop --machine cloud` when done or between edits).

```bash
A="$DAEX_CLI_PATH"
"$A" apple plan preview --ask --text
"$A" apple snapshot --text                                            # --screenshot for pixels, frame for scratch
"$A" apple tap-element --label "Sign in" --text
"$A" apple fill-element --identifier email-field --value ada@example.com --text
"$A" apple wait-for-element --label Welcome --text && "$A" apple foreground --text
```

For personal steps run `ui handoff apple --reason "…"`; on `human_hold_active` run `ui wait`, then re-observe (never bypass). **Devices & distribution:** `apple devices --physical` & `apple run --on my-iphone` require a trusted phone; `expo preview --phone` posts a mobile card (keep the link out of chat); explain `apple share --dry-run` + warnings before upload (`apple share crashes`, `apple share revoke --dry-run`); TestFlight (**daex-asc**) uses `apple release` or `apple release --machine cloud` (default vault team; confirm build/upload if no plan-card pick). Check `cloud status` for live rates/limits (**daex-proof-artifacts** for proof rules).

## Read on demand (`references/`)

| Topic | File |
|---|---|
| `apple plan` rules, standalone folders, physical iPhone, AppDrop `share`, TestFlight `release` | `references/planning-and-distribution.md` |
| Launch/stop, `snapshot`/`webDiagnostics`, `scroll-to`, `tap-element`/`fill-element`, gestures, handoffs | `references/targeting-and-safety.md` |
| Guarded `batch` (steps & multi-point `drag`→`touchPath`), `snapshot --diff`, Reflex `do`, `--plain` | `references/batch-and-speed.md` |
| Cloud iPhone abilities, tunnels, spend discipline, saved states, cloud release | `references/cloud-iphone.md` |
| Extra devices/runtimes/leases · Element edge cases & App Switcher · Proof & recording | `references/devices-and-runtimes.md`, `driving-details.md`, `recording-and-proof-details.md` |
| iPad windows · Rotation/Duo/3D renders · `apple test` · Settings/logs/stream · Error codes | `references/ipad-windows.md`, `rotation-fold-and-render.md`, `tests.md`, `device-settings-and-logs.md`, `troubleshooting.md` |
