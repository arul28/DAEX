# DAEX Apple Development

DAEX was called ADE: the CLI is `daex`, and `ade …` still works the same.
Always call `"$DAEX_CLI_PATH" …` (never a bare `daex`, and do not pass `--socket`).
Commands below written as `daex …` mean `"$DAEX_CLI_PATH" …`.

In PowerShell, use `& "$env:DAEX_CLI_PATH"` for every command. Use the chosen device and machine flags after planning.

```powershell
& "$env:DAEX_CLI_PATH" apple plan preview --ask --text
& "$env:DAEX_CLI_PATH" apple snapshot --text
```

Use this skill for iOS/iPadOS planning, devices, testing, proof and distribution.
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
"$DAEX_CLI_PATH" apple plan share --ask --text      # install link or TestFlight
"$DAEX_CLI_PATH" apple plan ship --ask --text       # archive and upload to TestFlight
```

(`daex expo plan <intent> --ask` is an alias for `daex apple plan`.)

Planning checks Xcode, peer Macs, cloud eligibility and rates, app stack,
capabilities, ASC teams and saved choices without waking a computer. A plan
always runs here (`--here` on a plan changes nothing); put `--here` on the
action (`apple launch --here`) for a one-time local simulator. Only my-iphone scans attached
phones. Follow `auto` for a ready free route. For `ask`, use `--ask` to let the
person choose; the card lists every option that could work, including ones
that aren't ready yet ("Asleep", "Not connected") with what each needs. Stop
when they choose Not now. Without a person, follow only `fallbackOptionId`
(non-publishing $0 or `stop`). A recommendation never authorizes upload.
Recheck with `--plan <planId>` if facts may have changed.

**The choice is the person's.** Never pick an option for them, free or paid,
and never open another card while one is waiting. A remembered choice
("Use this next time") runs without a card and the chat shows a one-line
receipt; don't ask again. A remembered paid choice is reused only at the price
they agreed to: a new price asks again. If they want to change a remembered
choice, run the same plan with `--change --ask`. One plan card is open per
chat; a newer one replaces the older one.

**Waiting for the person.** `--ask` waits about 90 seconds, inside your
shell's own tool timeout. Don't pass a shorter `--timeout-ms`. If it prints
`Waiting for the person's answer` (exit code 3, `answerWait.state: "waiting"`
in JSON), nothing ran and the card stays open. Then:

1. Pick nothing, open no other card, and don't re-run the plan.
2. End your turn with one short line: "Waiting for your answer below."
3. Their pick arrives in this chat as a message with the exact command to
   continue. Run it and carry on with its steps.

Never treat no answer as a refusal. `answerWait.state: "closed"` means the
card closed unanswered: ask the person in the chat before planning again.

**What would it take?** When the person only asks what an option needs or
costs (for example "what would it take to put this on TestFlight?"), run the
plan without `--ask` and answer in text. Don't raise a card for a question.

**Explain the choice in plain words when asked.** In two or three plain
sentences: what each option does on their phone or Mac, what it costs, and
roughly how long. No jargon: say "virtual iPhone" (not simulator), "install
link" (not IPA or AppDrop), "Apple's TestFlight app", "your Apple developer
account". Never name lanes, paths or device IDs. When they pick an option that
needs setup (an install link: Developer Mode, then the VPN profile, then a
free Apple ID; TestFlight: a paid Apple Developer account), offer to walk them
through it one step at a time, and confirm each step worked before the next.

**Shipping checklist.** The ship card lists what TestFlight still needs (the
Apple account, the app's own ID, the app in App Store Connect, Apple's
encryption question, an app icon). Send stays off until every line is done. A
"Fix it for me" click is the person's OK for that one change only: run the
steps the plan returns for it, then plan ship again with `--ask`.

Use `--json` to inspect `target.appRoot`, `facts` and each option’s `steps`.
Use `--path apps/mobile` to select one app or `--project-root <dir>` to discover
apps below a folder. Check the returned root, especially in a chat lane.
The person's own app folder outside the project (`/tmp/x/my-app`,
`$env:TEMP\my-app`) works: run the plan from that folder, or pass
`--project-root <its absolute path>`; its steps carry the same
`--project-root`. Such a plan offers every route: this Mac's simulator, an
iPhone, the free install link (AppDrop), another Mac on the account (free,
listed first on Windows and Linux), the DAEX Cloud iPhone (its own credit
card) and TestFlight (its own team checks). On another Mac the folder is sent
there first (only changed files; never `.env` files, keys, `node_modules`, a
repo inside it or links; `.gitignore` holds) into DAEX's own folder on that
Mac, never its projects. An Expo preview there keeps following saves, so Fast
Refresh shows edits made here; a changed package list is installed there too.
A folder the person registered as its own DAEX project
works the same way, and so does `--project-root project_<id>`. Refused, in
one line with the folder to use instead: another lane's worktree (also
another project's lane), this project's primary checkout. Run from such a
folder, the plan stops; it never plans your lane's app in its place. `apple
launch|test|share|release|run` run from the person's app folder build that
folder, not your lane's app. `--json` and `--text` are one or the other.
Run the chosen argv in order, replacing argv[0] (`daex`) with
`"$DAEX_CLI_PATH"`. Keep its lane, workspace and machine flags. Planning runs
here. A one-time destination needs no `devices use`, which changes later calls.
A sleeping Cloud Mac bills for time awake. Read its rate from `daex cloud status`.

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

New project? `daex apple scaffold --template swiftui MyApp` or
`daex expo init my-app` writes the offline starter. Plan from that app folder.
A new SwiftUI starter includes a unit test target, a placeholder app icon and
the export compliance setting. If the plan reports no XCTest target: for an
Expo app use its Jest or Vitest script (Expo apps don't test in Xcode); for a
native app add a test target (on Windows, in `project.yml`, then run the tests
on a Mac or the Cloud iPhone).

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
  `--only Target/Class/test` to filter, e.g. `MyAppTests/LoginTests/testValid`;
  see `references/tests.md`). A failed run, or one where no test ran, exits 1. A passing unit test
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

## Physical iPhone, sharing and release

- `daex apple devices --physical` reads Xcode’s connected iPhones and setup
  issues. For `daex apple run --on my-iphone`, pair over USB or Wi-Fi, trust
  the Mac, unlock the phone and enable Developer Mode. Keep a plan’s
  `--on <UDID> --no-save` to choose exactly that phone once. Use Xcode
  development signing.
- `daex expo preview --phone` publishes a temporary Metro relay. With Relay
  enabled, tap **Open on this iPhone** in DAEX Mobile. A plain running preview
  on a Mac shows that button too; the phone asks for the link when tapped
  (desktop: **Send to my iPhone** in the iOS tool). Check `daex apple expo-compat`
  first. If the App Store SDK differs, use a dev build, AppDrop or the
  `expo-upgrade` skill. Simulator Expo Go can use archived builds.
- **AppDrop ($0)** works away from a Mac too. Run `daex apple share --dry-run`
  and explain the result **before upload**. `--cloud` sends the checkout to
  the unsigned build runner. `daex apple share` uploads an unsigned IPA to
  Expo’s AppDrop. Anyone with the link can install it. First setup requires
  Developer Mode, AppDrop’s local VPN and a free Apple ID. Refresh every 7
  days. Push and purchases can fail, and Widgets, App Groups and iCloud can
  lose functionality. Review the detected warnings with the person first.
  A saved link can update in place. Use `--new` for a separate one.
  `daex apple share crashes <link>` reads reports. Preview deletion with
  `daex apple share revoke <link> --dry-run` and omit `--dry-run` to revoke.
- A finished `daex apple share` or `daex expo preview --phone` from a chat
  posts an **Open on this iPhone** card into that chat for DAEX Mobile. Say
  in one line that it's ready; don't paste the Expo link.
- **TestFlight** needs Apple Developer membership and **daex-asc**. Confirm
  the build and upload. `daex apple release` signs and uploads on this Mac,
  `daex apple release --machine "<Mac>"` on an enabled peer. Both accept
  `--dry-run`, `--export-only` and `--team <ASC-issuer>`. On paid plans
  `daex apple release --machine cloud` sends the source to the cloud builder
  and uses only the account vault’s default team. Choose a Mac for a different
  team. `--team-id` selects the Developer signing ID. Upload alone does not
  submit an app for review.

## 4. Drive the app

A snapshot reads elements. Use `snapshot --screenshot` for a PNG path. Name accessibility elements first.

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

For static proof (screenshots or a video), launch the requested app first. On that same destination check `apple snapshot` for the
expected screen. Stop on a blank phone or the wrong app. Clear transient UI.
On Cloud iPhone use `daex apple screenshot --machine cloud --caption "Home"`
or `daex apple record start --machine cloud` then `record stop --machine cloud`.
On a peer keep `--machine "<Mac>"` throughout. Check the returned proof ID in
`daex proof list` and review it before citing it (see **daex-proof-artifacts**).

Mac simulator examples

```bash
"$DAEX_CLI_PATH" apple screenshot --out shot.png --text       # files proof + prints cite:
"$DAEX_CLI_PATH" apple screenshot --no-proof --out /abs/tmp.png --text  # scratch only
"$DAEX_CLI_PATH" proof attach /abs/tmp.png --caption "Home" --text      # file that scratch shot as proof
"$DAEX_CLI_PATH" apple frame --out shot.png --text            # scratch frame, also without a viewer
"$DAEX_CLI_PATH" apple proof --caption "Home screen" --text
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
  and `daex apple status --machine cloud --text`. Keep the same `--slot` if set.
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

## Guarded input and changes

```bash
daex apple batch --steps '[{"action":"tap-element","label":"Search"},{"action":"type","text":"Ada"}]'
daex apple snapshot --diff
```

In Windows PowerShell, pipe the JSON to the command with `--steps -` to preserve its quotes.

Send 1–32 steps for one target. Supported actions are tap (x, y), tap-element (one of label, identifier, text or ref), type (text), key (key). Keep lane and device options outside the array. On a guard change, read `stoppedAt` (one-based), `completed` and the returned changes. Observe before continuing. Never replay a batch on a disconnect. Use individual steps across expected navigation or dialogs.

`--diff` compares with this caller’s previous read. The first read lists all elements. Apply `added` and `removed`. Each `changed` entry replaces its `previousRef`. An expired ref needs a fresh read. `unchanged` describes the available observation, including live pixels when reported. Verify the intended effect separately.

## Follow a goal

Run `daex apple do "Open Settings" --max-steps 4 --text` on the current target.
For an exact sequence use `do "Settings -> Appearance"`. Use the visible names in order.
The default limit is 8 clicks (1–32). Add `--no-replay` to skip reading and writing saved flows.
Use `--json` for status, step count and decision tier. Only `done` exits zero.

Reflex checks the live screen before each click. It can use saved steps, Jev, local OCR
and the chat’s low-cost model. If it returns `blocked_safety` or `escalate`, inspect
the current state before proceeding. Never repeat a partially delivered goal blindly.
