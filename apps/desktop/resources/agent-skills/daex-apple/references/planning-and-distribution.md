# Planning, standalone folders, physical iPhone, AppDrop & TestFlight

## 1. Deterministic planning (`daex apple plan`)

Run before starting a simulator, picking a Mac, spending Cloud iPhone credits, or distributing (first see **How the person gets a build** in SKILL.md):

```bash
"$DAEX_CLI_PATH" apple plan preview --ask --text    # preview / build / run on simulator
"$DAEX_CLI_PATH" apple plan test --ask --text       # run XCTest / UI tests
"$DAEX_CLI_PATH" apple plan my-iphone --ask --text  # run on the person's physical iPhone
"$DAEX_CLI_PATH" apple plan share --ask --text      # install link (AppDrop) or TestFlight
"$DAEX_CLI_PATH" apple plan ship --ask --text       # archive and upload to TestFlight
```

(`daex expo plan <intent> --ask` is an alias.)

- **How it decides:** checks Xcode, peer Macs, cloud eligibility/rates, app stack, capabilities, ASC teams, and saved choices without waking sleeping Macs. Planning always runs locally (`--here` belongs on actions like `apple launch --here` for a one-time local simulator). Only `my-iphone` scans attached phones.
- **Consent & waiting rules:**
  - Follow `auto` (ready $0 route) or the person's pick. For `preview` and `test` the pick answers "Where should iPhone work run?" for every build, run and test in its reach (chat, lane, project or everywhere), helpers and restarts included. It asks again by itself when the place can't do it or its price went up. Only when the place can't do your job: `--change --ask --why "<reason>"`.
  - For `ask`, pass `--ask` and allow >= 90 s (never pass a shorter `--timeout-ms`). A pick approves that option's steps, publishing included.
  - On exit 3, check `answerWait.state`. For `cooling`, tell the person you’ll wait for their computer and offer to show alternatives only on request. DAEX wakes this chat automatically. Never poll or open a picker while waiting. `waiting`: leave the card open, continue other work and don't plan again; the answer arrives with the command. `closed`: no answer is coming; ask the person in chat and wait for their reply before planning again.
  - Stop on **No** or **Not now**, and don't ask again until they write. Without a person, use only `fallbackOptionId` (non-publishing $0 or `stop`). Recheck stale facts with `--plan <planId>`.
- **Cost/setup questions:** omit `--ask` and reply in 2–3 plain sentences (what it does, cost, time). Use plain words ("virtual iPhone", "install link", "Apple's TestFlight app", "your Apple developer account"); never expose lanes, paths, or device IDs.
- For preview and test, use `--target here` or `--target "<Mac>"` when the person named a machine. The person's own pick wins over it. Omit `--ask` to inspect the plan without opening a card. A question about why the card appeared leaves a previous No in place.
- **Shipping checklist:** `ship` lists missing TestFlight requirements (Apple account, bundle ID, ASC app, export compliance, icon). A "Fix it for me" click approves that one change only — run its steps, then re-run `apple plan ship --ask`.
- **Another scheme or configuration:** `apple plan ship --scheme "<name>" --configuration <name> --ask`. Without them the release archives the default scheme with `Release`. Run the printed release command with `--dry-run` in place of `--upload` first: on a Mac it checks that scheme (a cloud release checks it only in its build).
- **Executing steps:** replace `argv[0]` (`daex`) with `"$DAEX_CLI_PATH"` and preserve workspace, device, machine, and slot flags. A one-time destination needs no `devices use`. A sleeping Cloud Mac bills once awake — check `daex cloud status --text`.

## 2. App roots, scaffolding & standalone folders

- New app: `daex apple scaffold --template swiftui MyApp` (includes unit test target, placeholder icon, export compliance) or `daex expo init my-app`. Plan from the app folder.
- **Several apps in one repo:** `plan` without `--path` prints `[CHOOSE APP]`, each app and its command, and posts no card. Choose from your task (the app you changed, or the one the person named). If the task covers more than one, run each app's plan and steps, one at a time. Don't ask the person which app; the card that follows names the app you chose.
- Use `--path apps/mobile` or `--project-root <abs-dir|project_<id>>` (`--json` shows `target.appRoot`, `facts`, and option `steps`; `--json` and `--text` are mutually exclusive).
- Standalone folders outside the project (`/tmp/x/my-app`, `$env:TEMP\my-app`) work on local Mac, physical iPhone, AppDrop, peer Macs (changed files synced safely without `.env`/keys/`node_modules`; Expo Fast Refresh follows saves), Cloud iPhone, and TestFlight.
- Refused: another lane's worktree or this project's primary checkout (never falls back to your lane's app).

## 3. Physical iPhone, Expo relay, AppDrop & TestFlight

- **Physical iPhone:** `daex apple devices --physical --text` lists USB/Wi-Fi phones and setup issues. `daex apple run --on my-iphone` requires pairing, trusting the Mac, unlocked phone, Developer Mode, and Xcode dev signing. Keep a plan's `--on <UDID> --no-save` for one-time targeting.
- **Stream to DAEX Mobile:** the `my-iphone` card's `watch-in-mobile` row runs the app on this Mac's lane simulator with `--watch-on-phone` (on `apple launch` or `expo preview`), which posts a **Watch on this iPhone** card; DAEX Mobile opens the chat's live simulator from it. Nothing installs. Say in one line it's ready to watch from the phone.
- **Expo Go relay:** `daex expo preview --phone` publishes a temporary Metro relay and posts an **Open on this iPhone** card for DAEX Mobile (say in one line it's ready; never paste the Expo link). Check `daex apple expo-compat` first; if the App Store SDK differs, use a dev build, AppDrop, or `expo-upgrade`.
- **AppDrop ($0, Free & paid, no Mac/GitHub/card):** always run `daex apple share --dry-run` **before upload**; tell the person a warning they have not seen (`--cloud` builds in usually under 30 min under the monthly build limit, sending app source). Anyone with the link can install; first setup needs Developer Mode + local VPN + free Apple ID (7-day refresh; push/IAP/widgets/App Groups/iCloud/associated domains/Sign in with Apple limited). Saved links update in place (`--new` for a new link). Crashes: `daex apple share crashes <link>`; delete preview: `daex apple share revoke <link> --dry-run`.
- **TestFlight (**daex-asc**):** without a plan-card pick, confirm build & upload first. `daex apple release --upload` (this Mac), `--machine "<Mac>"` (peer Mac) or `--machine cloud` (Free & paid, no Mac/GitHub/card/credits, usually under 30 min, shares the monthly build limit with AppDrop; uses default vault team enabled for DAEX Cloud, else `appstore_off_in_cloud`; pick a Mac for another team) all take `--dry-run` (Macs also `--export-only`). Team flags: `--team <ASC-issuer>`, `--team-id <dev-team>`. Upload alone does not submit for App Review. On a Mac, "Signing keychain" warns if a CI keychain is on the search list (`errSecInternalComponent`).
