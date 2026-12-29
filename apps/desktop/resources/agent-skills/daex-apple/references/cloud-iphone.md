# DAEX Cloud iPhone: abilities, routing, Duo, landscape, limits

Read with the **DAEX Cloud iPhone** section of `SKILL.md`. Everything here is
for `ios@cloud` (or one command with `--machine cloud`). Use
`"$DAEX_CLI_PATH"` for `daex`. Run `daex apple status --machine cloud --text`
before using credits. Keep the same `--slot <name>` on each phone command,
including status, tunnels, captures and stop. A slot name takes 1–16 lowercase
letters, digits, hyphens or underscores. Check live account limits before
opening another slot. Never stop a phone held by someone else.

## Models

| `--device` | Phone | Screen (points) |
| --- | --- | --- |
| `iphone` (default) | iPhone 17 Pro | 402x874 |
| `iphone-pro-max` | iPhone 17 Pro Max (the 6.9-inch App Store size) | 440x956 |
| `iphone-duo` | iPhone Duo, Apple's foldable | 466x678 closed, 951x669 open |
| `ipad` | iPad Pro | about 834x1210 |

All run iOS 27 (the Duo on iOS 27.1 or 27.2, depending on the phone). There
is no other model, runtime or UDID to pick: `daex apple start` refuses a Mac
simulator's flags by name. For another model, an older iOS or a physical
device, use a Mac (`daex devices use ios@<Mac>`).

## Abilities

Every cloud iPhone does: `snapshot` (screen as text), `act` steps, taps,
typing, swipes, `screenshot`, `record`, `launch` (build and run), `install
--app`, `relaunch`/`terminate`, `open-url`, `logs`, `appearance`,
`content-size`, `control location|push|grant|revoke|reset_permissions`, launch
arguments and `--env` values, and a Duo's `fold closed|open`.

The rest depends on which kind of phone it is:

| Ability (`--needs` name) | Commands | Kind A | Kind B |
| --- | --- | --- | --- |
| `tests` | `daex apple test` | yes | no |
| `uninstall` | `daex apple uninstall --bundle-id <id>` | yes | yes |
| `storekit` | `control storekit <file.storekit>` | yes | yes |
| `locale` | `control locale <id>` | yes | no |
| `timezone` | `control timezone <tz>` | yes | no |
| `statusBar` | `control status_bar` | yes | no |
| `perf` | `daex apple perf [--seconds N]` | no | yes |
| `network` | `daex apple network [--limit N] [--filter <text>]` | no | yes |
| `a11yAudit` | `daex apple a11y-audit` | no | yes |
| `a11ySettings` | `daex apple a11y-settings [get\|set\|reset]` | no | yes |
| `deviceState` | `daex apple device-state <list\|snapshot\|diff\|userdefaults\|sqlite>` | no | yes |
| `shake` | `control shake` | no | yes |
| `orientation` | `control orientation landscape\|portrait` | no | yes |
| `pinch` | `daex apple pinch 2 --label "Map"`, step `pinch @x,y 0.5` | no | yes |
| `foldBook` (a Duo half open) | `daex apple fold book` | yes | no (closed and open only) |
| `tunnel` | `daex apple tunnel <port>`, `daex expo preview` | yes | yes |
| Key chords and arrows | `daex apple key k --cmd`, `key left` | its own answer | yes |
| `snapshot --full` | the whole tree | a file link | elements off the screen too, marked `offscreen` |
| Builds | `launch` | on the phone itself (part of its credits) | before the phone starts, at the phone's credits a minute |

`daex apple status --text` names these in words; it never names who runs the
phone.

## Debug a running app

Keep the machine and slot from the preview. Check live abilities before
requesting a diagnostic. Never post raw network data or private app state.

```bash
daex apple network --limit 20 --filter api --machine cloud
daex apple a11y-audit --machine cloud
daex apple a11y-settings get --machine cloud
daex apple a11y-settings set --increase-contrast --machine cloud
daex apple a11y-settings reset --machine cloud
daex apple device-state list --machine cloud
daex apple device-state snapshot --machine cloud
daex apple device-state diff <snapshot-id> --machine cloud
daex apple control storekit ./Products.storekit --machine cloud
```

Cloud iOS simulators support `--increase-contrast` here (plus `content-size`
and `appearance`); `--bold-text`, `--reduce-motion`, and `--display-size` are
Android-only and refused on iOS simulators (use a Mac simulator's
`daex apple accessibility` for reduced motion). Restore
the prior settings after checking. For a listed app file, use `device-state
userdefaults --plist <path> [--key <key>]` or `device-state sqlite --db <path>
--sql "<read query>"`. StoreKit simulation never validates live purchases.

## Tunnel to a local server

Both Kind A and Kind B (Revyl) support tunnels. A tunnel exposes only the
selected local development server to the phone. Keep credentials out of it.

Run `daex apple tunnel 3000 --machine cloud --text` to reach a development
server listening on this machine's loopback. Use the returned
`http://127.0.0.1:<phonePort>` inside the phone. The phone port can differ
from the local port. `daex apple tunnel status --machine cloud` lists the
tunnels on this machine. Use `daex apple tunnel stop 3000 --machine cloud`
for one or omit the port for all.

With no phone running, the tunnel starts a capable phone on Free or paid plans.
If a running phone lacks the ability, use `daex apple stop --machine cloud`
and rerun the command. The tunnel reconnects while the phone is running.
Check the status for the current port after a reconnect. HTTP and WebSockets
both pass through, and both leave the phone's idle stop timer in effect (see
`daex apple status --text`).

`daex expo preview --machine cloud` sets up this tunnel for Metro and opens
Expo Go or the app's own Debug build. See **daex-expo** for setup and cleanup.

## Routing: which phone you get

- With no phone running, `start`, `launch`, `install`, `test`, `open-url`,
  `state restore`, a setting or a tunnel starts one. Reads and input
  (`snapshot`, `act`, `screenshot`, `logs`, `perf`, `network`, `relaunch`,
  `state list`, …)
  start nothing: they say that the phone is off. With no need, Kind A starts
  (Kind B only when Kind A is busy, on a paid plan).
- For a phone with an ability (the table above): Kind A when it can, else
  Kind B. `daex apple launch --needs a,b` (or `start`) picks one ahead. A need no one phone does (`tests` with `perf`) is
  refused: do them on separate phones.
- **Every plan** has both kinds and every ability: SwiftUI, Metal, XCTest, Expo
  Go, Expo apps with custom native code, and the Kind B tools. Only credits
  limit them. When Kind A is busy, only a paid plan gets Kind B in its place.
- **No-Mac install links and TestFlight releases** use no credits and share a
  monthly build limit of their own. "DAEX Cloud is seeing heavy usage right
  now" on one means wait or build on a Mac. The cloud iPhone still works.
- **A running phone never changes.** A command it can't do is refused with
  "This cloud iPhone can't …": `daex apple stop`, then `daex apple launch
  --needs <name>` to get one that can. The stop ends its apps and their data: reinstall after.
- `status` with no phone running lists "A new cloud iPhone can also" and
  "Started with --needs <name>, a new cloud iPhone can". With a phone running it lists what that phone does.

## When something isn't there

| Missing | Try instead (and its limit) |
| --- | --- |
| anything | A Mac's simulator does all of it: `daex machines list --projects --text`, then `daex devices use ios@<Mac>` (asks no credits; needs a Mac on the account) |
| `orientation` | A SwiftUI preview with `#Preview(traits: .landscapeLeft)`, or the `ipad` model; a layout check only, no live rotation |
| `perf` | Instruments on a Mac |
| `tests` | `daex apple test` on a Mac, or CI |
| `shake` | Call the shake handler from a debug launch argument |
| `pinch` | The app's own zoom control or a double tap |
| `locale` | `relaunch --bundle-id <id> -- -AppleLanguages "(fr)" -AppleLocale fr_FR` (the app's own strings; system UI stays English) |
| `storekit` | A Mac with the `.storekit` file |
| a screen that won't read as text | `screenshot`, then `tap x y` in the screenshot's points (pixels / 3) |

## iPhone Duo

- Boots closed, on the outer screen. `daex apple fold open` uses the inner
  screen flat, `fold book` half open (Kind A only), `fold closed` goes back.
- Each fold answers once that screen is in use and names the new size. Every
  position changes: `snapshot` again before `tap x y`.
- `daex apple posture` and `status` say which screen is in use, as this
  machine last folded it (a fold in the viewer or on another machine shows
  after the next `fold`).
- A fold with no phone running starts a Duo. On a running phone of another
  model it says to stop first; `daex apple start --device iphone-duo` after.
- For proof of a fold, `record start`, then the folds, then `record stop` (see
  the recording limit below), or a screenshot per posture.

## Landscape (`control orientation`)

- Kind B only. Landscape is one fixed side (the phone can't pick left or
  right). The home screen never turns: open an app first.
- `screenshot` comes back upright, in the landscape screen's pixels.
- An app's own screen and system alerts read as text in landscape points;
  taps by label and by `tap x y` aim at the landscape screen.
- Some apps answer no text while landscape (Safari does): the screen text says
  so. Use the screenshot and `tap x y`, or turn back to portrait to read.
- `control orientation portrait` before you stop, if a later step reads text.

## Limits

- The default slot is shared across chats and machines. Keep an approved
  session alive with `daex apple extend --minutes 5 --machine cloud` (the
  /extend operation). Check the new limit in the answer. Idle stops and
  credit limits still apply.
- Credits count from start to stop at the live rate shown in `daex cloud
  status --text`, idle minutes included; the phone stops by itself after its
  idle timeout (shown in `daex apple status --text`), shortly after an agent's
  turn ends (when no person opened its controls), at the session cap, or when
  the credits run out.
- `record`: Kind B ends a recording by itself after 3 minutes (sooner, about
  a minute, on a busy screen: about 160 MB); `record stop` then saves what it
  has. Keep takes short.
- `--env` values: no spaces in a value (Kind A); pass those as launch
  arguments after `--`.
- `content-size` takes iOS's sizes: `xs` … `xxxl`, `ax-m` … `ax-xxxl`, or the
  Mac's names (`accessibility-large`); no numeric scale.
- Launch first and confirm the app with `daex apple snapshot --machine cloud`.
  Use `daex apple screenshot --machine cloud --caption "Home"` or
  `daex apple record start --machine cloud` then `daex apple record stop --machine cloud`.
  Review the returned artifact in the proof drawer. A temporary link can expire.

## Spend discipline & working fast

The phone bills for active run time from start to stop, idle time included
(check live rates, usage, and idle stop timers with `daex cloud status --text`
and `daex apple status --text`).

1. **Budget first.** Decide how many minutes the check needs (usually 2–5) and
   report minutes used at the end (`daex apple stop` prints them).
2. **Build before starting a phone.** Where `daex apple status` reports builds
   run before the phone starts, use `daex apple build` to fix compile errors
   with no phone. It uses the phone's credits a minute while it builds (also when it
   fails), and asks first. `launch` installs the unchanged build
   without rebuilding, at no build credits, also one that another computer of the
   account made (`--clean` always builds). An Expo app's Release build with only
   JavaScript changes usually skips the native compile (a full one runs if it can't). Start a build once: the same `launch` or `test` again waits for
   the one that runs. With changed source, a new one on the same phone cancels it. A failed build prints first errors; `daex apple build-log <id>
   --out <file>` (or `--grep <pattern>`) reads the full log with no phone.
3. **One visit for every look.** Drive every state in one session via launch
   arguments (`daex apple relaunch --bundle-id <id> -- -Flag YES`), deep links
   (`daex apple open-url`), `appearance`, `content-size`, and `control location`,
   then run `daex apple stop` immediately.
4. **Stop between looks.** Run `daex apple stop` while editing code or reading
   screenshots. A stopped phone drops its installed apps; `daex apple state
   save <name>` / `restore <name>` / `list` / `delete <name>` persists signed-in
   app state across phones (only worth saving when restoring many times).
5. **Read with `snapshot`, batch with `act`.** Prefer `snapshot` (text) over
   screenshots except for visual checks/proof, and chain steps in one `act`
   call (`act 'tap "Sign In"' 'fill #email a@b.c' 'tap "Continue"'`).
6. **Metal shaders & prebuilt `.app`s.** Projects with `.metal` shaders build
   and test like any other. An app built elsewhere goes on with
   `daex apple install --app <path>`. That normally uses no build credits. If
   the direct upload fails, a short cloud build registers the app: it uses
   credits and asks first.
7. **Cloud TestFlight release (Free & paid, no Mac, no credits):**
   `daex apple release --upload --machine cloud` builds an Xcode or Expo app
   (usually under 30 min; monthly build limit shared with install links — wait,
   use a Mac, or Pro/Max at the limit), signs with the default vault ASC key
   (enabled for DAEX Cloud, else `appstore_off_in_cloud`), and uploads with no
   phone started. Flags: `--build-number`, `--team-id`, `--bundle-id`, `--path`,
   `--scheme`, `--configuration`, `--xcode`, `--clean`. Other team: `--machine
   "<Mac>" --team <issuer>`. Never change `daex cloud phone-provider`.
