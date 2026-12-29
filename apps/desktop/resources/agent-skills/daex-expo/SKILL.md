---
name: daex-expo
description: "Expo/React Native: create Expo or SwiftUI app offline in milliseconds, run Expo Go with Fast Refresh on lane iOS simulator (`daex expo preview`), compiled build with custom native code, release to TestFlight without Expo account."
---

# DAEX Expo

DAEX was called ADE: the CLI is `daex`, and `ade …` still works the same.
Commands below written as `daex …` mean `"$DAEX_CLI_PATH" …`.
**Did the person already agree to a way to get builds?** Use it again with no
plan, card or question. An install link: `daex apple share --dry-run`, then
`daex apple share` (**daex-apple**, "How the person gets a build"). Only
TestFlight always needs `plan ship --ask` and their Send for each upload.

Else first run `daex apple plan <preview|my-iphone|share|ship|test> --ask` from
the app folder (`daex expo plan` is an alias) and keep the machine, lane and
path it returns. The choice is the person's: never pick for them. A saved
choice runs without a card (to change it: `--change --ask`). On exit 3 nothing
ran: do what the command prints. Explain setup one step at a time (no jargon:
"virtual iPhone", "install link"). See **daex-apple** for waiting, simulator
controls and proof. An Expo app tests with Jest or Vitest, not XCTest.

For "send it to a friend", the install link (AppDrop) works for anyone with an
iPhone; Expo Go needs the Expo Go app (and DAEX Mobile for one tap). Phone
previews and install links run in a lane. The starter has a placeholder icon
and `ITSAppUsesNonExemptEncryption: false`, so the release check passes.

For simulator goals use `daex apple do "<goal>"` (see daex-apple/references/guide.md).

## Make a new app

When the person asks for an Expo app (or a SwiftUI app), write the bundled
starter. It needs no network and asks no questions:

```bash
"$DAEX_CLI_PATH" expo init my-app --name "My App" --text        # Expo SDK app, TypeScript
"$DAEX_CLI_PATH" apple scaffold --template swiftui MyApp --text  # SwiftUI Xcode project
```

- Do not run `npx create-expo-app`: it prompts and downloads a template.
- The starter sets `ios.bundleIdentifier` (`com.example.<name>`;
  `--bundle-id-prefix` changes the prefix). Existing files stay as they are.
- New Project in the DAEX app stays an empty folder. Make the app from chat.
- A starter outside the project (`/tmp/x/my-app`) previews on your lane's
  simulator: `daex expo preview --project-root /tmp/x/my-app --install`.
  A fresh starter has no `node_modules`, so the first preview needs
  `--install` (the plan adds it). Every route works for that folder: the
  simulator, Expo Go or an install link on an iPhone, the DAEX Cloud iPhone
  (its own credit card), another Mac on the account (free; the folder is
  sent there and saves follow it) and TestFlight. Each planned step carries
  `--project-root <folder>`. Registering it (`daex projects add`) is never
  needed and takes no route away.
- `expo preview|stop|status|init` refuse an unknown flag (`--instal`,
  `--prot 9999`) with exit 2 and a did-you-mean; nothing runs.

## Run it: Expo Go with Fast Refresh

```bash
"$DAEX_CLI_PATH" expo preview --install --text     # first run: npm install, then open
"$DAEX_CLI_PATH" expo preview --text               # later runs
"$DAEX_CLI_PATH" expo preview --path apps/mobile --text   # a monorepo app
```

One call does all of this:

1. It finds the app (the lane, else its one Expo app in a top folder, `apps/*` or `packages/*`).
2. It caches Expo Go for the app's SDK once per machine.
3. It installs Expo Go only when the device does not have that build.
4. It starts Metro on Node 24 (DAEX's own, else a new enough Node on PATH),
   or reuses the Metro that runs.
5. It starts Expo Go on the project's `exp://` link (iOS asks nothing).

The call returns in a few seconds, before the JS bundle is loaded. Wait for
the app's own text: `daex apple wait-for-element --text "<text>" --timeout-ms 20000`.

**Do not run it again after an edit.** Save the file: Fast Refresh shows the
change in one or two seconds. Then check the new text with `daex apple
wait-for-element --text "<new text>" --exact --timeout-ms 5000` (`--exact`
needs the whole text, so the old screen cannot pass) or `daex apple screenshot
--no-proof --out /abs/shot.png`. Both work on the DAEX Cloud iPhone too.

- `daex expo status --text` lists the lane's Metro servers.
- `daex expo stop --text` stops them. A lane's Metro also stops when the lane
  is archived or deleted, and when DAEX quits.
- `--open-drawer` shows the device to the person.

## One tap on a physical iPhone

With no way chosen yet, run `daex apple plan my-iphone --ask`. Check `daex apple expo-compat --path apps/mobile`.
A phone can install only the App Store Expo Go SDK. If the project lags it,
explain both versions and offer `expo-upgrade`, a development build on a paired
iPhone or `daex apple share --dry-run` to review AppDrop. An archived SDK
working on the simulator does not establish compatibility on a phone.

Once chosen, `daex expo preview --phone` publishes a temporary Metro relay.
Once it's ready, the chat gets an **Open on this iPhone** card: have the person
tap it in DAEX Mobile with Relay enabled. Keep the link private. On a Mac
this also previews on the simulator. On Windows and Linux the CLI starts
Metro without a simulator. `daex apple expo-tunnel-start` starts just the relay
and Metro. Close the relay with `daex apple expo-tunnel-stop`.
Expo Go on a real iPhone opens a relayed app only when this computer's Expo CLI
and Expo Go are signed in to the same Expo account; the plan's step says
to run `npx expo login --browser` first when the CLI isn't. If the phone shows an
error after a pick, fix that error (sign-in, packages, a restart) and run the
same steps again. Never plan with `--ask` again for it.
While a preview runs, the person can publish the link themselves: **Open on
this iPhone** in DAEX Mobile or **Send to my iPhone** in the desktop iOS tool.
You never get that link. On a Mac, leave a plain preview running instead of
adding `--phone` when the person only might want it on their phone.

## Preview on the DAEX Cloud iPhone or another Mac

Run `"$DAEX_CLI_PATH" expo plan preview --ask --text` (alias for `daex apple
plan preview --ask --text`) before choosing a peer Mac or the DAEX Cloud
iPhone.

- **DAEX Cloud iPhone:** `daex expo preview --machine cloud --text` gives Fast
  Refresh over a tunnel on both kinds of phone. It opens Expo Go, or for custom
  native code the app's own Debug build: compiled once in the cloud (uses credits,
  asks first), then used again until the native code changes. `--build` forces the
  own build; `--expo-go` never compiles. DAEX adds `expo-dev-client` only on the
  build runner. An app with a committed `ios/` must have it: run `npx expo install
  expo-dev-client`, or use the Release launch below. Install dependencies
  locally first. Omit Mac-only `--install` on cloud. Check `daex expo status
  --machine cloud`, close with `daex expo stop --machine cloud`, and stop the
  phone with `daex apple stop --machine cloud` when done. For the Release app with
  no dev server, run `daex apple launch --machine cloud --configuration Release`
  (the build uses credits, then the phone does). See **daex-apple**
  (`references/cloud-iphone.md`).
- **Another Mac:** `--machine "<Mac>"` syncs your code and runs Metro beside
  that Mac's simulator (add `--install` the first time). For the person's own
  folder (`--project-root <folder>`, no repo needed) only changed files are
  sent, and a background `daex expo follow` sends each save after it, so Fast
  Refresh works; it stops after 2 hours with no edit or with `daex expo stop`. A changed
  `package.json` or lockfile is installed there on the next save or preview.

## When Expo Go cannot run the app

The preview compiles the app instead when one of these is true:

- The app has `expo-dev-client`.
- The app has a native module that Expo Go lacks (for example
  `react-native-vision-camera` or `@react-native-firebase/*`).
- The app has a committed `ios/` folder.
- Metro reports `availableRuntimes` without `expo`.

The compile runs `expo prebuild` (only when `ios/` is missing or generated),
then xcodebuild into the lane's cache, then it launches the app against the
same Metro. The answer's `route` is `expo-go` or `dev-build`, and `reasons`
says why. Use `--build` to always compile and `--expo-go` to never compile.

| Error code | What to do |
| --- | --- |
| `deps_missing` | Run again with `--install`, or run `npm install` in the app folder. |
| `several_expo_apps` | Name one with `--path`. |
| `expo_go_unavailable` | Expo Go has no build for this SDK. Run again with `--build`. |
| `needs_bundle_id` | Add `expo.ios.bundleIdentifier` to `app.json`, then run again. |
| `needs_cocoapods` | Ask the person to install CocoaPods (`brew install cocoapods`). Do not install it yourself. |
| `build_failed` | Read the log the answer names (`expo-xcodebuild.log`). |

## Expo's own skills

The first preview copies Expo's open-source agent skills (`expo-router`,
`expo-ui`, `expo-upgrade` and more, from github.com/expo/skills, MIT) into
the project's `.daex/skills/`. Git ignores them through `.git/info/exclude`.
Use them for Expo APIs. `daex expo skills --text` updates them.
Name an app with `daex expo skills apps/mobile --text` or `--path`.

## Release to TestFlight or the App Store (no Expo account)

Run `"$DAEX_CLI_PATH" expo plan ship --ask --text` first; its Send
approves that one upload. Use `daex apple release` (Mac or `--machine "<Mac>"`) or
`daex apple release --machine cloud --upload` (Free & paid, no credits, monthly build
limit). See **daex-asc**.

## Optional: Expo's hosted services

Suggest Expo's remote MCP only when the person asks for EAS Update (OTA JS
updates), EAS Workflows or Expo Observe. Connect it with
`daex mcp servers add expo --reason "<why>" --url https://mcp.expo.dev/mcp`.
It signs in with the person's Expo account in the browser.
