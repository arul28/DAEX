---
name: daex-apple
description: "Run, preview, test, install on an iPhone, share or ship an iOS, SwiftUI or Expo app: start with `daex apple plan <intent> --ask`, never raw xcodebuild/simctl or a generic run skill. Simulator on Mac or DAEX Cloud iPhone (even Windows/Linux). Find/create lane device, stream, drive by element query, screenshots, recordings, proof, SwiftUI previews."
---

# DAEX Apple development

Always invoke `"$DAEX_CLI_PATH"`. Start with `apple plan` before choosing a machine, starting a device, using credits or distributing. Use `preview`, `test`, `my-iphone`, `share` or `ship`. For a cost or setup question omit `--ask` and explain options in plain words without paths or device IDs.

```bash
A="$DAEX_CLI_PATH"
"$A" apple plan preview --ask --text
```

In PowerShell, use `& "$env:DAEX_CLI_PATH"` for every command. Keep the selected device and machine flags.

```powershell
& "$env:DAEX_CLI_PATH" apple plan preview --ask --text
& "$env:DAEX_CLI_PATH" apple snapshot --text
# daex apple do "<goal>" — see references/guide.md
# Guarded batch and snapshot --diff in references/guide.md
```

Check the returned app root. Use only this lane or the person's standalone folder. Run the chosen steps in order with `"$A"`, preserving workspace, device and machine flags. Follow `auto` or a remembered choice at its agreed price. Never pick for someone or open a second card. A pick on the plan card is the person's approval for that option's steps, publishing included: never ask again with your own question tool. Allow at least 90 seconds. Exit 3 with `waiting` means end with “Waiting for your answer below.” Resume on their returned command. If closed unanswered ask before replanning. Stop on Not now. Without a person use only the nonpublishing $0 fallback or stop. A fix approval covers just that change. Replan afterward. Recheck stale facts with `--plan <planId>`.

## Run and verify

For a new app use `apple scaffold --template swiftui MyApp`. Use `apple launch --follow --open-drawer` for native apps, `apple test` for XCTest, and **daex-expo** for `expo preview` on Expo Go. Never open or script Simulator.app or use `--foreground` or `--window`.

```bash
"$A" apple snapshot --text
"$A" apple tap-element --label "Sign in" --text
"$A" apple fill-element --identifier email-field --value ada@example.com --text
"$A" apple wait-for-element --label Welcome --text
"$A" apple foreground --text
```

Confirm each effect. Use `type`, `key`, `tap`, `swipe`, `long-press`, `open-url`, `relaunch` and `terminate`. For personal steps `ui handoff apple --reason "…"`. During a hold use `ui wait`, then observe again. Never bypass a hold.

For gameplay, animation or timing checks, use `apple record-start --plain` and verify the saved duration. The default demo can speed up small movements.

Use `snapshot --screenshot` for image context or `frame` for scratch. Verify the correct app and final state before proof. Never capture via simctl. See **daex-proof-artifacts** for `apple screenshot`, `apple proof`, `record-start` and `record-stop --keep`. Read `references/cloud-iphone.md` before cloud use. Check `cloud status` for cost and idle limits. Run `apple stop --machine cloud` when finished or between long edits.

## Devices and distribution

Read `references/guide.md` before device setup, remote builds, sharing or shipping. Choosing a device or team alone never authorizes upload; a pick on the plan card does (see above). `apple devices --physical` and `apple run --on my-iphone` require the chosen trusted phone. `expo preview --phone` creates a temporary relay. Use the mobile card and keep the link out of chat.

Explain `apple share --dry-run` and warnings before upload. Anyone with the link can install. Cloud builds send the source. A sleeping Cloud Mac bills once awake. Check its rate first. Use `apple share crashes` and preview `apple share revoke` with `--dry-run`. For TestFlight read **daex-asc**. Without a plan-card pick, confirm build and upload first. Then use `apple release` or `apple release --machine cloud` with the default vault team. Wait for every ship requirement.
