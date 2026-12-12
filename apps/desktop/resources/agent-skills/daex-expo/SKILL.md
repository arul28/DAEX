---
name: daex-expo
description: "Expo / React Native apps: make a new Expo (or SwiftUI) app offline in milliseconds, run it on the lane's iOS simulator in Expo Go with Fast Refresh (`daex expo preview`), get a compiled build when it has custom native code, and release to TestFlight with no Expo account."
---

# DAEX Expo

DAEX was called ADE: the CLI is `daex`, and `ade …` still works the same.
Commands below written as `daex …` mean `"$DAEX_CLI_PATH" …`.
`daex expo <verb>` is the same as `daex apple <verb>` in Expo's words, so the
**daex-apple** skill covers the simulator itself (screenshots, taps, proof).

## Make a new app

When the person asks for an Expo app (or a SwiftUI app), write the bundled
starter. It needs no network, asks no questions and takes a few milliseconds:

```bash
"$DAEX_CLI_PATH" expo init my-app --name "My App" --text        # Expo SDK app, TypeScript
"$DAEX_CLI_PATH" apple scaffold --template swiftui MyApp --text  # SwiftUI Xcode project
```

- Do not run `npx create-expo-app`. It prompts, downloads a template, and
  fails on Node 18.
- The starter sets `ios.bundleIdentifier` (`com.example.<name>`;
  `--bundle-id-prefix` changes the prefix). Existing files stay as they are.
- New Project in the DAEX app stays an empty folder. Make the app from chat.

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
the app's own text: `daex apple wait-for-element --text "<text>" --timeout-ms 20000`
(the first bundle of a run takes about 5 seconds).

**Do not run it again after an edit.** Save the file: Fast Refresh shows the
change in one or two seconds. Then check the screen with `daex apple
find-element --text "<text>"` or `daex apple screenshot --no-proof --out
/abs/shot.png`.

- `daex expo status --text` lists the lane's Metro servers.
- `daex expo stop --text` stops them. A lane's Metro also stops when the lane
  is archived or deleted, and when DAEX quits.
- `--open-drawer` shows the device to the person.

## Preview on the DAEX Cloud iPhone

On Windows, Linux or a Mac without Xcode, install the project's dependencies
and run `daex expo preview --machine cloud --text`. Use `--path apps/mobile`
in a monorepo. A chat that chose `daex devices use ios@cloud` can omit
`--machine cloud`.

Expo Go and Fast Refresh use the phone's `tunnel` ability on Free and paid
plans. If a running phone lacks that ability, finish your work there, run
`daex apple stop --machine cloud`, and retry the preview. The first preview
uploads Expo Go. Further previews on the same phone reuse that install.

Use `daex expo status --machine cloud` to see Metro and its tunnel.
`daex expo stop --machine cloud` closes both. Use
`daex apple stop --machine cloud` when done with the phone. Metro traffic
leaves the phone's idle stop timer in effect (read live timers and credit rates
from `daex apple status --text` and `daex cloud status --text`). Use the
phone's controls while previewing. A phone used only by an agent can also stop
shortly after its turn ends. Rerun preview if a reconnect changes the phone
port.

When the project requires custom native code or its own iOS build, preview
gives the `daex apple launch --machine cloud --configuration Release` command
for a compiled build on a supported plan.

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

## Other machines

- **A simulator on another Mac:** add `--machine "<Mac>"`. DAEX syncs your
  code to that Mac first, and Metro runs there beside the simulator. Add
  `--install` the first time, because `node_modules` does not sync.
- **The DAEX Cloud iPhone:** add `--machine cloud` or choose `ios@cloud`.
  Metro runs on the machine running DAEX. For projects with custom native
  code, use `daex apple launch --machine cloud --configuration Release`.

## Expo's own skills

The first preview copies Expo's open-source agent skills (`expo-router`,
`expo-ui`, `expo-upgrade` and more, from github.com/expo/skills, MIT) into
the project's `.daex/skills/`. Git ignores them through `.git/info/exclude`.
Use them for Expo APIs. `daex expo skills --text` updates them.

## Release to TestFlight or the App Store (no Expo account)

- **On a Mac (this Mac, or another Mac with `--machine "<Mac>"`):**
  1. Run `npx expo prebuild --platform ios` (Node 22.13 or later) to write `ios/`.
  2. Archive and upload `ios/*.xcworkspace` with Xcode and `daex asc` (see
     **daex-asc**; when `daex asc` is unavailable, use the `asc-xcode-build`
     and `asc-release-flow` skills).
- **With no Mac (paid plan):** run `daex apple release --machine cloud` to
  archive, sign with the account's App Store Connect key, and upload straight
  to TestFlight (see **daex-apple**).

EAS Build is not needed for either path.

## Optional: Expo's hosted services

Suggest Expo's remote MCP only when the person asks for EAS Update (OTA JS
updates), EAS Workflows or Expo Observe. Connect it with
`daex mcp servers add expo --reason "<why>" --url https://mcp.expo.dev/mcp`.
It signs in with the person's Expo account in the browser.
