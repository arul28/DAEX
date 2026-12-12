---
name: daex-asc
description: "Any App Store Connect task: TestFlight, App Store releases and review, builds, signing (certificates, profiles, bundle IDs), app creation, privacy declarations, metadata, screenshots, IAP/subscriptions, crashes, feedback, reviews, and CloudKit. Run every step through `daex asc …` with the account's key; connect with `daex integrations connect appstore`, never ask for a .p8 or Apple ID password in chat. Also how to compile and ship an iOS or Expo app when this computer is not a Mac."
---

# DAEX App Store Connect

DAEX was called ADE: the CLI is `daex`, and `ade …` still works the same.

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
- **"Turned off on this computer"**: the person chose which computers receive
  the key (Settings › Integrations › App Store Connect › Computers). Ask them to
  enable this computer or run the step on an enabled computer.

## Run App Store Connect through `daex asc`

`daex asc <args…>` runs DAEX's pinned `asc` **v7.17.0** binary with the
account's key (using short-lived ES256 bearer tokens for standard REST calls and
an ephemeral isolated config directory for signing/build commands). Never run raw
`asc`, `xcrun altool` with a key, or fastlane with keys.

Output and exit codes are `asc`'s own. Pass `--output json` when parsing.

### Public API-key commands (work immediately with `daex asc`, no web login)

```bash
# Release dashboard & preflight
daex asc apps list --output table
daex asc status --app <APP_ID> --output json
daex asc status --all-apps --output table
daex asc validate --app <APP_ID> --version <VER> --platform IOS --deep

# Builds, TestFlight & publishing
daex asc builds list --app <APP_ID> --limit 5 --output table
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
daex asc crashes --help
daex asc feedback --help
daex asc reviews list --app <APP_ID>
daex asc cloudkit --help

# Signing & capabilities
daex asc signing --help
daex asc bundle-ids list --output table
```

### Web-session commands (`asc web …` — require a user-owned Apple Account web session)

`asc` v7.17.0 supports key App Store Connect & Developer Portal flows that are
not on Apple's public API via `daex asc web …`. These require the person's local
Apple Account web session (do **not** ask for their password in chat; tell them
what interactive command to run or guide them):

- **Create a new app record**: `daex asc web apps create --name "My App" --bundle-id "com.example.app" --sku "MYAPP123"`
- **App Privacy declarations**: `daex asc web privacy plan --app <APP_ID> --file ./privacy.json` and `daex asc web privacy apply --app <APP_ID> --file ./privacy.json --confirm`
- **App Groups (Developer Portal)**: `daex asc web app-groups list|create|assign|set`
- **Review & Resolution Center inspection**: `daex asc web review list|show --app <APP_ID>`
- **Agreements & Business status**: `daex asc web agreements status`, `daex asc web business --help`

Note: Signing new **Paid Applications / Tax / Banking** agreements still requires
the Account Holder in App Store Connect on the web.

## Accurate TestFlight expectations

- **Export compliance**: Set `ITSAppUsesNonExemptEncryption` in `Info.plist`
  (`false` if the app only uses standard HTTPS / Apple OS encryption) or run
  `daex asc builds update --uses-non-exempt-encryption false`, otherwise builds
  stall in `MISSING_EXPORT_COMPLIANCE`.
- **Internal testers**: Available as soon as Apple finishes processing the build
  (typically ~5–15 minutes).
- **External groups & public TestFlight links**: The first build of a new version
  requires **Beta App Review** (typically ~24 hours) before external testers or
  the public link can install it.

## Where to compile (iOS build or archive)

Pick the first that fits, in this order:

1. **This computer is a Mac** (a DAEX Cloud Mac counts): build here with `xcodebuild`.
2. **The person has a Mac on their DAEX network**: run
   `daex machines list --projects --text`, ask the person once which Mac to use,
   then run the build there with `--machine "<Mac>"`. Never start a new cloud Mac
   only to compile.
3. **No Mac**: use DAEX's cloud release build through `daex apple` (see the
   `daex-apple` skill and `daex help apple`). It signs with the same account key.
   Do not name the service behind it.

## Expo apps

`npx expo prebuild --platform ios` writes a normal `ios/*.xcworkspace`. Build,
archive, and upload it like any Xcode app with `xcodebuild` and `daex asc`. No
Expo account or Expo cloud build is needed.

## Deep workflows

When running `daex asc` inside a project, DAEX syncs an allowlist of MIT-licensed
workflow guides from `rorkai/app-store-connect-cli-skills` into
`<project>/.daex/skills/` (`asc-release-flow`, `asc-testflight-orchestration`,
`asc-build-lifecycle`, `asc-submission-health`, `asc-metadata-sync`,
`asc-shots-pipeline`, `asc-crash-triage`, etc.). Always run every command they
show through `daex asc …` and skip any manual auth/key setup steps.
