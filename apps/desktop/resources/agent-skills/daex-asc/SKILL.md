---
name: daex-asc
description: "App Store Connect: TestFlight, releases/review, builds, signing (certificates, profiles, bundle IDs), app creation, privacy declarations, metadata, screenshots, IAP/subscriptions, crashes, feedback, reviews, CloudKit. Compile/ship iOS or Expo without a Mac. Always use `daex asc` with account key. `daex integrations connect appstore`, never ask for .p8 or Apple ID password in chat."
---

# DAEX App Store Connect

DAEX was called ADE: the CLI is `daex`, and `ade …` still works the same.

Use `"$DAEX_CLI_PATH"` wherever this guide says `daex`. For a new build, start
with `daex apple plan ship --ask --text`. Its card lists what TestFlight still
needs (the Apple account, the app's own ID, the app in App Store Connect,
Apple's encryption question, an app icon) and keeps Send off until each is
done. A "Fix it for me" click is the person's OK for that one change only:
run the steps the plan returns, then plan ship again. When the person only
asks what TestFlight would take, run the plan without `--ask` and answer in
text. If `--ask` is still waiting, pick nothing and do what it prints. The
card's Send approves that upload; without a card, confirm the app, team and
destination first. Always ask before an App Store submission or a change to
tester access. Tell the person in
plain words what TestFlight needs: a paid Apple Developer account, the app in
App Store Connect, a build (usually under 30 min in cloud, then ~5–30 min for
Apple to process), and Apple's review (~1 day) before outside testers can
install it. Offer to walk them through each step, one at a time.

## Connecting & keys

DAEX stores one or more App Store Connect team API keys (Admin role) in the
person's encrypted account vault. You never see the key and never need it.

- Check status: `daex integrations status appstore --text`.
- Not connected: run `daex integrations connect appstore --reason "<what you will do>"`.
  The person gets a card in this chat with 1-click **Sign in with Apple ID**
  (runs strictly on their computer to create and verify a team API key; password
  is never saved) or a `.p8` key fallback. If the person did not ask for App
  Store Connect, ask in words first.
- Never ask for an Apple ID password, 2FA code, `.p8` file, Key ID, or Issuer
  ID in chat. Never write a key file, `~/.asc` config, or keychain item yourself.
- **Multiple teams**: when the person connected more than one team, DAEX
  automatically picks the team bound to this project (Settings › Integrations ›
  App Store Connect), or the default team. Override for one command with
  `daex asc --team "<team name or issuer ID>" <args…>`.
- **"Turned off on this computer" / `appstore_off_in_cloud`**: key limited to
  chosen computers (Settings › Integrations › App Store Connect › Computers);
  cloud releases read it as DAEX Cloud. Enable it there or use an enabled Mac.

## Run App Store Connect through `daex asc`

`daex asc <args…>` runs DAEX's managed App Store Connect CLI with the
account's key (using short-lived ES256 bearer tokens for standard REST calls and
an ephemeral isolated config directory for signing/build commands). Never run raw
`asc`, `xcrun altool` with a key, or fastlane with keys.

Check the running version with `daex asc --version`. Pass `--output json` when parsing.
`daex asc --machine "<Mac>" apps list --output table` uses one enabled
computer. Pass an actual machine name, never `--machine cloud` or a list.
The receiving computer needs access to the key. For a project with multiple
teams, check its per-project binding before any write. An issuer selects the
ASC API key. The ten-character Developer team ID selects Xcode signing.

### Public API-key commands (work immediately with `daex asc`, no web login)

```bash
# Release dashboard & preflight
daex asc apps list --output table
daex asc status --app <APP_ID> --output json
daex asc status --all-apps --output table
daex asc validate --app <APP_ID> --version <VER> --platform IOS --deep

# Builds, TestFlight & publishing
daex asc builds list --app <APP_ID> --limit 5 --output table
daex asc builds info --app <APP_ID> --latest   # the newest build: processing state, expiry
daex asc builds update --app <APP_ID> --latest --uses-non-exempt-encryption false
daex asc testflight groups list --app <APP_ID>
daex asc publish testflight --app <APP_ID> --ipa <PATH> --group <GROUP>
daex asc release --help

# Monetization (IAP, subscriptions, product catalog)
daex asc iap setup --app <APP_ID> --type NON_CONSUMABLE --reference-name "Pro" --product-id "com.example.pro"
daex asc catalog plan --file ./catalog.json
daex asc catalog apply --file ./catalog.json

# Metadata, screenshots & Asset Library
daex asc metadata pull --app <APP_ID>
daex asc screenshots list --help
daex asc asset-library view --app <APP_ID>

# Diagnostics, feedback, reviews & CloudKit
daex asc testflight crashes list --app <APP_ID>
daex asc testflight feedback list --app <APP_ID>
daex asc reviews list --app <APP_ID>
daex asc cloudkit --help

# Signing & capabilities
daex asc signing --help
daex asc bundle-ids list --output table
daex asc bundle-ids create --identifier "com.example.app" --name "My App"
```

### Web-session commands (`asc web …` — require a user-owned Apple Account web session)

`daex asc web …` covers App Store Connect and Developer Portal tasks outside
Apple's public API. By default DAEX runs `daex asc` in strict isolation
(`ASC_BYPASS_KEYCHAIN=1`) and never reads local `asc` profiles or Keychain
sessions. If the person wants `daex asc` (including `daex asc web …`, with or
without a DAEX `.p8` key) to use their computer's local `asc` login, **only the
person** can turn on **Use this Mac's local `asc` login** in Settings ›
Integrations › App Store Connect or directly inside the `daex integrations
connect appstore` card. Once enabled, `daex integrations status appstore --text`
also surfaces the local Apple web-session status and upcoming expiry so
scheduled review checks can spot re-login needs in advance. Guide the person
through `daex asc web auth login` in their own terminal and keep passwords out of chat.

**When a `daex asc web …` command fails, read the `DAEX:` lines under its error.**
They say when the Apple web session expired (Apple ends one on its own, so a
scheduled lookup can fail with no change on your side). Then:

1. Do not retry, and do not report the lookup as empty: it did not run.
2. Do the part that needs no web session with the API key; the error names the
   commands that still work. `daex asc bundle-ids capabilities list --bundle
   <BUNDLE_ID>` reads what a bundle ID has enabled. Only what Apple's web portal
   manages has to wait.
3. Ask the person to run `daex asc web auth login` in their own terminal on that
   computer, then run the command again.

- For `daex asc web auth login --provider-id`, use the numeric App Store Connect provider ID. The ten-character Apple Team ID is for signing.
- If `daex asc web bundle-ids capabilities enable` reports a verification error, check `daex asc web bundle-ids view --bundle-id <RESOURCE_ID>` and `daex asc bundle-ids capabilities list --bundle <BUNDLE_ID>` before retrying. The change may have succeeded.
- **Create a new app record**: `daex asc web apps create --name "My App" --bundle-id "com.example.app" --sku "MYAPP123"`.
  With an App Store Connect key it registers the bundle ID too. To register one
  on its own (a widget's, or before the web session works):
  `daex asc bundle-ids create --identifier "com.example.app" --name "My App"`.
  When the local `asc` login is off, give the person
  `daex://settings/integrations.appstore` and wait.
- **App Privacy declarations**: `daex asc web privacy plan --app <APP_ID> --file ./privacy.json` and `daex asc web privacy apply --app <APP_ID> --file ./privacy.json --confirm`
- **App Groups (Developer Portal)**: `daex asc web app-groups list|create|assign|set`
- **Review & Resolution Center inspection**: `daex asc web review list|show --app <APP_ID>`
- **Agreements & Business status**: `daex asc web agreements status`, `daex asc web business --help`

Note: Signing new **Paid Applications / Tax / Banking** agreements still requires
the Account Holder in App Store Connect on the web.

## Accurate TestFlight expectations

- If `testflight beta-details` is unknown, use `daex asc builds build-beta-detail view --build-id <BUILD_ID>`.
- **Export compliance**: Set `ITSAppUsesNonExemptEncryption` in `Info.plist`
  (`false` if the app only uses standard HTTPS / Apple OS encryption) or run
  `daex asc builds update --uses-non-exempt-encryption false`, otherwise builds
  stall in `MISSING_EXPORT_COMPLIANCE`.
- **Internal testers**: Ready once Apple processes the build (~5–30 minutes).
- **External groups & public TestFlight links**: The first build of a new version
  requires **Beta App Review** (typically ~24 hours) before external testers or
  the public link can install it.

## Archive and upload

- `daex apple release --dry-run` checks local setup and asks App Store Connect
  (read-only) whether the bundle ID is registered and the app exists. "No app
  with bundle ID … in App Store Connect" means: offer to create it (ask the
  person first), then dry-run again. A `com.example.*` bundle ID is a starter
  placeholder; ask the person for their own before releasing. Use
  `daex apple release --machine "<Mac>" --dry-run` on an enabled peer.
  Omit `--dry-run` to archive, sign and upload. On either Mac, `--export-only`
  skips the upload and `--team <issuer>` picks a team for just this command.
- `--team` is the App Store Connect team (an issuer ID). `--team-id` is the
  ten-character Developer Team ID Xcode signs with, needed only when the project
  names none: `daex apple plan ship` fills it in from Apple. A release with no
  team stops before it archives. `--bundle-id` renames the app only; its
  widgets and other extensions keep their own IDs. Apple wants an extension's
  ID to start with the app's, so for an app that has them change the IDs in the
  project instead.
- `daex apple release --machine cloud --upload` builds Xcode and Expo apps on Free &
  paid plans (no Mac, GitHub, card or credits; usually under 30 min; monthly
  build limit shared with install links — wait, use a Mac, or Pro/Max at the
  limit). Uses default vault team (enabled for DAEX Cloud, else
  `appstore_off_in_cloud`); takes `--dry-run` and `--team-id`. Use a Mac for
  another team or `--export-only`.
- Use `--path apps/mobile` in a monorepo. Expo needs no Expo account or EAS
  Build. Check the processed build, export compliance and tester group before
  promising access. TestFlight upload and App Review submission are separate.

## Deep workflows

When running `daex asc` inside a project, DAEX syncs an allowlist of MIT-licensed
workflow guides from `rorkai/app-store-connect-cli-skills` into
`<project>/.daex/skills/` (`asc-release-flow`, `asc-testflight-orchestration`,
`asc-build-lifecycle`, `asc-submission-health`, `asc-metadata-sync`,
`asc-shots-pipeline`, `asc-crash-triage`, etc.). Always run every command they
show through `daex asc …` and skip any manual auth/key setup steps.
