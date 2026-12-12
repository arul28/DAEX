---
name: daex-apple
description: "iOS app or SwiftUI view running on a simulator via `daex apple`, on a Mac or, from any machine (Windows, Linux), the DAEX Cloud iPhone: plan the best free or cloud route (`daex apple plan <intent> --ask`), find or create the lane's device, boot and stream it, drive by element query, screenshots, recordings, proof, SwiftUI previews."
---

# DAEX Apple Development

DAEX was called ADE: the CLI is `daex`, and `ade …` still works the same.
Always call `"$DAEX_CLI_PATH" …` (never a bare `daex`, and do not pass `--socket`).
Commands below written as `daex …` mean `"$DAEX_CLI_PATH" …`.

This skill owns iOS/iPadOS simulator planning, driving, testing, and proof.
For macOS apps, Electron apps, or web pages, see **daex-computer-use**. For
Expo starters and Fast Refresh details, see **daex-expo**. For App Store
Connect operations, see **daex-asc**.

## 1. Start here: plan the route (`daex apple plan`)

Before starting a simulator, picking a Mac, spending Cloud iPhone credits, or
choosing how to share/ship, run the deterministic resolver:

```bash
"$DAEX_CLI_PATH" apple plan preview --ask --text    # preview / build / run on simulator
"$DAEX_CLI_PATH" apple plan test --ask --text       # run XCTest / UI tests
"$DAEX_CLI_PATH" apple plan my-iphone --ask --text  # run on the person's physical iPhone
"$DAEX_CLI_PATH" apple plan share --ask --text      # TestFlight or static daex proof
"$DAEX_CLI_PATH" apple plan ship --ask --text       # archive & upload to TestFlight / App Store
```

(`daex expo plan <intent> --ask` is an alias for `daex apple plan`.)

What `plan` does:
- Inspects local Mac Xcode/runtime readiness, ranked peer Macs on the person's
  DAEX network, Cloud iPhone eligibility & live credit rates, app stack &
  capabilities (Expo Go vs native, Push, IAP/StoreKit, Widgets, App Groups,
  iCloud), App Store Connect teams, physical iPhone hook, saved preferences,
  and spend consent — without waking sleeping cloud computers.
- **Obvious, free path** (e.g. ready local Mac, single online peer Mac, or
  saved free preference): returns `mode: "auto"` with the exact commands to run.
- **Real decision or credit cost** (multiple Macs, offline saved Mac with only
  paid Cloud left, Cloud iPhone/Mac spend, multi-target monorepo, unbound ASC
  team): with `--ask`, posts a clean user-only question card in chat, waits for
  the person's pick, saves their preference/spend cap if chosen, and returns
  the exact commands to run.
- **Headless / full-auto:** never quietly spends credits (`fallbackOptionId` is
  always a `$0` option or `"stop"`).
- Pass `--plan <planId>` to detect if facts changed (`plan_stale` + fresh plan).
- Never attempt to write saved preferences directly; only a human's card pick or
  the desktop Apple device picker can save them.

Check live status or capabilities anytime with `"$DAEX_CLI_PATH" apple status --text`.

## 2. Four rules before your first device command

- **Always call `"$DAEX_CLI_PATH"`, never a bare `daex`.**
- **Never open or script Simulator.app.** No `open -a Simulator`, no AppleScript,
  no `launch --foreground` or `open-device --window`. DAEX reads the framebuffer
  via `ade-sim-helper` and streams it inside the app.
- **Never capture proof with `xcrun simctl io … screenshot` or `recordVideo`.**
  Always use `daex apple screenshot` / `daex apple record-start` + `record-stop`
  so proof is owned by this lane and chat.
- **Confirm every state change before reporting it.** A tap or type returning
  `ok` only means input was sent. Verify with `apple foreground`, `apple
  assert-visible`, `apple wait-for-element`, or `apple snapshot`. Confirm the
  final screen before `record-stop`.

## 3. Launch, test, and manage the lane's device

- **Expo app:** run `"$DAEX_CLI_PATH" expo preview --text` (see **daex-expo**).
  Do not run `apple launch` on an Expo Go app on a Mac.
- **Xcode / native app (one command):**
  ```bash
  "$DAEX_CLI_PATH" apple launch --follow --open-drawer --text
  ```
  Finds or creates the lane's simulator, boots it, builds with Xcode (running
  XcodeGen if only `project.yml` exists), installs, launches, and claims the
  drawer. Pass `--configuration Release` when Debug differs (e.g. test backend).
  Pass app arguments after `--` (put `--text` before `--`). Use `--no-build`
  when already installed; use `apple apps --text` only when choosing among
  multiple targets.
- **Tests:** `"$DAEX_CLI_PATH" apple test --scheme <scheme> --text` (add
  `--only Suite/Test` to filter; see `references/tests.md`). A passing unit test
  never substitutes for simulator visual proof when visual proof was requested.
- **One device per lane:** `"$DAEX_CLI_PATH" apple start --text` creates or
  boots the lane's own simulator without asking. Never create simulators with
  `xcrun simctl create`. A busy simulator held by another chat is not a blocker
  — make the lane's own with `start` (or use `apple lease` when sharing one on
  purpose).
- **Human hold (`human_hold_active`):** When a person takes over the simulator
  or Cloud iPhone, never work around it or take it over. Run `daex ui wait --text`
  to receive their hand-back note. To hand control to the person (e.g. Apple ID
  password), run `daex apple handoff --reason "…" --text`.
- **Stop vs shutdown:** `apple stop` powers the simulator off (and stops billing
  on Cloud iPhone); `apple shutdown` only releases this chat's session claim.

## 4. Drive the app

Name accessibility elements, not pixels:

```bash
A="$DAEX_CLI_PATH"
"$A" apple snapshot --text
"$A" apple tap-element --label "Sign in" --text
"$A" apple fill-element --identifier email-field --value ada@example.com --text
"$A" apple wait-for-element --label Welcome --timeout-ms 8000 --text
"$A" apple assert-visible --label Welcome --text
"$A" apple foreground --text
```

Common controls:
- Open installed app / URL: `apple relaunch --bundle-id <id> --text`,
  `apple open-url "https://…" --text`, `apple terminate --bundle-id <id> --text`.
- Focused input: tap field first, then `apple type "text" --submit --text` or
  `apple key return --text` (`escape`, `delete`, `space`, arrows, `--cmd`/`--shift`).
- Context menu: `apple long-press 120 420 --duration-ms 1000 --text` or
  `tap-element --label "Item" --hold-ms 1000`.
- Coordinate fallback (only if no element query matches): `tap`, `drag`, `swipe`,
  `scroll`, `select`.
- Hardware & orientation: `apple button home|lock|app-switcher`, `apple rotate
  portrait|landscape-left|landscape-right`, `apple fold closed|book|open` +
  `apple posture` (iPhone Duo), `apple window --left|--split|--fill` (iPad).
- Show device to the user: `apple show --text` (tools pane) or `apple show --floating --text`.

## 5. Proof and recording

Clear banners, toasts, cookie dialogs, and popups before capturing (see
**daex-proof-artifacts**). `screenshot` and `record-stop` file proof to this
lane and chat automatically and print a `cite:` line to paste into your reply:

```bash
"$DAEX_CLI_PATH" apple screenshot --out shot.png --text       # files proof + prints cite:
"$DAEX_CLI_PATH" apple screenshot --no-proof --out /abs/tmp.png --text  # scratch only
"$DAEX_CLI_PATH" apple frame --out shot.png --text            # fast decoded frame while streaming
"$DAEX_CLI_PATH" apple proof-bundle --caption "Home screen" --text
"$DAEX_CLI_PATH" apple record-start --overlays on --label "flow" --text
"$DAEX_CLI_PATH" apple record-stop --keep --text
```

- Agent input auto-starts a recording unless `--no-record` or
  `apple auto-record off` is set. Mark demo steps with `daex proof step "<label>"`.
- `screenshot --out` resolves relative to cwd; `frame --out` must stay inside
  the build root.
- For PR proof, always use static `daex proof` captures (screenshots/videos).

## 6. DAEX Cloud iPhone (summary)

When `daex apple plan` selects `DAEX Cloud iPhone` (`ios@cloud` / `--machine cloud`):
- Supported models: `iphone` (default), `iphone-pro-max`, `iphone-duo`, `ipad`
  (iPhone/iPad only — watchOS/tvOS/visionOS/macOS require a Mac).
- Always run `daex apple stop --machine cloud` when finished or between long
  edits. Read live credit rates and idle stop timers from `daex cloud status --text`
  and `daex apple status --text` (never guess them).
- Deep Cloud iPhone abilities, tunnels, Duo folding, saved states, build logs,
  and cloud TestFlight releases live in `references/cloud-iphone.md`.

## 7. Reference files

Read on demand (or `daex skill show daex-apple references/<file>`):

| Topic | File |
| --- | --- |
| DAEX Cloud iPhone abilities, tunnels, spend discipline, saved states, cloud release | `references/cloud-iphone.md` |
| Extra devices, runtimes, lifecycle, idle power-off, leases | `references/devices-and-runtimes.md` |
| iPad window layouts (`apple window`) | `references/ipad-windows.md` |
| Rotation, iPhone Duo folding, `duo-skill`, 3D renders | `references/rotation-fold-and-render.md` |
| Element query edge cases & closing apps via App Switcher | `references/driving-details.md` |
| `apple test` output, `--only`, DerivedData | `references/tests.md` |
| Proof ownership, external drives, demo videos | `references/recording-and-proof-details.md` |
| Device settings, logs, SwiftUI previews, live stream flags | `references/device-settings-and-logs.md` |
| Error codes & troubleshooting | `references/troubleshooting.md` |
