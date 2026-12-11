---
name: daex-asc
description: "Any App Store Connect task: TestFlight, App Store releases and review, builds, signing (certificates, profiles, bundle IDs), app metadata, screenshots. Run every step through `daex asc …` with the account's key; connect with `daex integrations connect appstore`, never ask for a .p8 or its IDs in chat. Also how to compile and ship an iOS or Expo app when this computer is not a Mac."
---

# DAEX App Store Connect

DAEX was called ADE: the CLI is `daex`, and `ade …` still works the same.

## The key

The account has one App Store Connect team key (Admin role). DAEX keeps it.
You never see it and never need it.

- Check it: `daex integrations status appstore --text`.
- Not connected: run `daex integrations connect appstore --reason "<what you will do>"`.
  The person gets a card in this chat, picks their `AuthKey_<KEYID>.p8`, and
  DAEX checks it with Apple before it saves it. If the person did not ask for
  App Store Connect, ask in words first.
- Never ask for the `.p8` file, its text, the Key ID or the Issuer ID in chat.
  Never write a key file, `~/.asc` config or keychain item yourself.
- "Turned off on this computer": the person chose which computers get the key
  (Settings › Integrations › App Store Connect). Ask them to turn this computer
  on, or do the step on a computer that has it.

## Run App Store Connect through `daex asc`

`daex asc <args…>` runs DAEX's own `asc` (App Store Connect CLI 7.17.0) with
the key. Never run a raw `asc`, `xcrun altool` with a key, or fastlane with keys.

```bash
daex asc apps list --output table
daex asc builds list --app <APP_ID> --limit 5 --output table
daex asc --help                 # asc's own command list
daex asc <command> --help       # flags of one command
```

Output and exit codes are asc's own. Use `--output json` when you parse.

## Where to compile (iOS build or archive)

Pick the first that fits, in this order:

1. **This computer is a Mac** (a DAEX Cloud Mac counts): build here with
   `xcodebuild`.
2. **The person has a Mac on their DAEX network**: run
   `daex machines list --projects --text`, ask the person once which Mac to
   use, then run the build there with `--machine "<Mac>"`. Never start a new
   cloud Mac only to compile.
3. **No Mac**: use DAEX's cloud release build through `daex apple` (see the
   daex-apple skill and `daex help apple`). It signs with the same account key.
   Do not name the service behind it.

## Expo apps

`npx expo prebuild --platform ios` writes a normal `ios/*.xcworkspace`. Build,
archive and upload it like any Xcode app, with `xcodebuild` and `daex asc`.
No Expo account and no Expo cloud build are needed.

## Steps Apple only allows on the web

The API cannot do these. Give the person the exact page and what to click:

- **The first app record**: App Store Connect › Apps › + › New App (name,
  bundle ID, SKU, primary language). Do this before the first upload.
- **App Privacy** questions: the app's App Privacy page.
- **The first review submission** and any review reply in Resolution Center.
- **Agreements, tax and banking** for paid apps.

After the person finishes, go on with `daex asc`.

## Deep workflows

For long flows (release, TestFlight groups, signing sync, screenshots,
localized metadata), read the upstream MIT guides in
`https://github.com/rorkai/app-store-connect-cli-skills` on demand. Run every
command they show as `daex asc …`, not `asc …`, and skip their key setup steps.
