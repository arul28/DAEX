# Planning, standalone folders, physical iPhone, AppDrop & TestFlight

## 1. Deterministic planning (`daex apple plan`)

Run before starting a simulator, picking a Mac, spending Cloud iPhone credits, or distributing:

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
  - For `ask`, pass `--ask` and allow >= 90 s (never pass a shorter `--timeout-ms`). Never pick for the person or open a second card. A plan-card pick **is** the person's approval for that option's steps (publishing included — never re-ask with your question tool).
  - Exit 3 (`answerWait.state: "waiting"`): pick nothing, open no other card, don't re-run. Carry on with work that needs no iPhone; when nothing is left, end your turn with **"Waiting for your answer below."** The answer arrives with the command to run.
  - `answerWait.state: "closed"`: closed unanswered, which is not a No — ask in one line of your reply before replanning. Stop on **No** or **Not now**, and don't ask again until they write. Without a person, use only `fallbackOptionId` (non-publishing $0 or `stop`). Recheck stale facts with `--plan <planId>`.
- **Cost/setup questions:** omit `--ask` and reply in 2–3 plain sentences (what it does, cost, time). Use plain words ("virtual iPhone", "install link", "Apple's TestFlight app", "your Apple developer account"); never expose lanes, paths, or device IDs.
- For preview and test, use `--target here` or `--target "<Mac>"` when the person named a machine. The person's own pick wins over it.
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
- **AppDrop ($0, works without a Mac):** always run `daex apple share --dry-run` and review warnings with the person **before upload** (`--cloud` sends source to the unsigned build runner). Anyone with the link can install; first setup needs Developer Mode + local VPN + free Apple ID (refresh every 7 days; push/IAP/widgets/App Groups/iCloud/associated domains/Sign in with Apple may be limited). Saved links update in place (`--new` for a new link). Read crashes with `daex apple share crashes <link>`; preview deletion with `daex apple share revoke <link> --dry-run`.
- **TestFlight (**daex-asc**):** without a plan-card pick, confirm build & upload first. `daex apple release --upload` (this Mac) or `daex apple release --upload --machine "<Mac>"` (peer Mac) take `--dry-run` or `--export-only` instead of `--upload`. Team flags include `--team <ASC-issuer>`, `--team-id <dev-team>`. On paid plans `daex apple release --upload --machine cloud` builds in cloud using the account vault's default team (pick a Mac for another team). Upload alone does not submit for App Review. The dry run's "Signing keychain" line warns when a CI job's keychain is on the Mac's search list: signing can take its key and fail with `errSecInternalComponent`.
