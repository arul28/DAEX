# App Store Connect

App Store Connect supports one or more Apple Developer team API keys (`.p8`) per
DAEX account, with 1-click **Sign in with Apple ID** onboarding on desktop and
per-project team binding. Agents use keys through `daex asc …` and never see
them.

## The vault contract

Teams live across two account vault items (`shared/appStoreConnect.ts`), keeping
100% backwards compatibility with single-key readers and the cloud release
builder while preventing older desktop clients from erasing extra teams during
Verify:

- Primary item: scope `all`, kind `integration`, key `appstore` — strictly the
  legacy single-key JSON shape for the default team:
  `{ keyId, issuerId, privateKeyPem, keyName?, teamName?, verifiedAt? }`.
- Companion item (written whenever >1 team or per-project bindings exist):
  scope `all`, kind `integration`, key `appstore_teams` — holds all connected
  teams (`teams: AppStoreConnectTeamCredential[]`), `primaryTeamId`,
  `primaryTeamName`, and `projectTeams: Record<string, string>` (project scope
  key → team `issuerId`). All writes use CAS revision protection.

Which computers receive the vault items is controlled by their computer scope
(`where`). A computer outside it receives no value ("withheld"), so `daex asc`
and writes there fail closed and status reports "Off on this computer". A cloud
TestFlight release (`daex apple release --machine cloud`) reads the default team
key as DAEX Cloud (`forCloud: true`): if `where` excludes DAEX Cloud, the server
refuses with 409 `appstore_off_in_cloud`, and `apple plan ship` and `--dry-run`
report it unavailable.
A signed-out computer keeps its keys in its own encrypted credential file
(`app-store-connect` and `app-store-connect-teams`), never synced or uploaded
unless explicitly migrated.

## 1-Click Sign in with Apple ID (desktop-local only)

`appleIdSignIn.ts` runs strictly in the local computer's brain (never exposed on
remote sync so Apple ID passwords never travel over a relay):

1. Creates an ephemeral `0o700` temp directory with `ASC_BYPASS_KEYCHAIN=1`,
   `ASC_WEB_DONT_STORE_PASSWORD=1`, `ASC_WEB_SESSION_CACHE_BACKEND=file`,
   `ASC_WEB_SESSION_CACHE_DIR=<tmp>/web-cache`, `ASC_WEB_NO_AUTO_LOGIN=1`,
   `DO_NOT_TRACK=1`, and `ASC_TELEMETRY_DISABLED=1`.
2. Runs `asc web auth login` with `ASC_WEB_PASSWORD` in child env only (never
   argv, never logged; cleared from memory immediately after login) and a
   loopback `127.0.0.1` IPC bridge for `--two-factor-code-command` (supporting
   trusted-device 6-digit codes, SMS with multi-phone selection, and macOS USB
   security keys).
3. Enumerates available teams via a read-only provider probe (`ASC_READ_ONLY=1`)
   and always requires explicit team confirmation before listing or minting an
   Admin key (refusing automatic creation if provider identity cannot be
   confirmed).
4. Checks `asc web api-keys list --output json` with strict JSON/completeness
   validation (failing closed on truncation, malformed output, or individual-only
   fallback): if an active `"DAEX"` team key already exists, warns and lets the
   person either create a fresh key or switch to the `.p8` tab with the Key ID
   prefilled.
5. Mints an `ADMIN` team key via `asc web api-keys create` (passing both
   `--public-provider-id` and `--provider-id`), preserves the one-time `.p8` in
   encrypted pending storage on this computer before deleting the plaintext file
   so failed verification/save never loses it, verifies it with
   `asc apps list --limit 1 --output json`, saves to the captured DAEX account
   vault (revalidating sign-in identity), and wipes `<tmp>` in `finally`.
6. **Adding another team without a second sign-in.** When the Apple ID has
   other teams not yet connected, a completed session stays signed in
   ("warm") until `addTeamUntil`: at most 10 minutes after it finished, and
   always 4 minutes before the sign-in's 15-minute limit so a picked team's
   key steps are never cut off. Teams the account already had do not count as
   left. Its 2FA bridge closes at once; only the `0o700` folder with Apple's
   web session is kept. Settings reads it with `appleIdWarmSession` (the team
   step, `needs_team`; never shown to another DAEX account) and
   `appleIdSelectTeam` on that session runs the same key steps for the next
   team, after emptying the last team's key folder. Cancel, a DAEX account
   change, the brain exiting, the deadline, or connecting the last team wipes
   the folder. After that, adding a team asks
   for a new sign-in, and the page says why in one line.

## Running `daex asc`

- Multi-team selection: `--team <name|issuerId>` / `DAEX_ASC_TEAM` wins, then
  the current project's bound team in `projectTeams` (honoring `--project-root`
  and active account project aliases), then the default team. A release reads
  the bound team under every address of the repository this computer proved.
- Standard REST API subcommands receive fresh on-demand ES256 JWTs via an
  authenticated loopback `ASC_BEARER_TOKEN_COMMAND` (`withAscBearerTokenEnv`) so
  the raw `.p8` key and plaintext JWTs never touch disk and long-running runs
  renew cleanly. Commands that need the raw key (`xcode`, `signing`, `publish`,
  `distribute`, `auth`, `web`, `--watch`/`--wait`) receive `ASC_PRIVATE_KEY`
  inside an ephemeral config directory wiped on exit. All inherited `ASC_*`
  auth/web variables are stripped case-insensitively.
- On first use in a git project, `ascProjectSkills.ts` non-blockingly syncs an
  allowlist of non-conflicting MIT skills from pinned
  `rorkai/app-store-connect-cli-skills` into `<project>/.daex/skills/` using an
  interprocess lock, content hashes, atomic renames, a 3-line DAEX preamble, and
  `info/exclude` entries so user-created and user-modified folders are never
  overwritten.
- **Local `asc` login opt-in (default OFF, user-only, this-desktop-only):**
  Stored per-computer in the encrypted device credential store under
  `APP_STORE_CONNECT_LOCAL_LOGIN_DEVICE_KEY` (never synced to the vault). When
  OFF (default), every `daex asc` run keeps `ASC_BYPASS_KEYCHAIN=1` and an
  ephemeral `ASC_CONFIG_PATH`. Only the person directly on that desktop
  (`ADE_ACTION_USER_ONLY` + `ADE_ACTION_THIS_DESKTOP_ONLY`) can toggle it ON in
  Settings › Integrations › App Store Connect or the local in-chat connect card.
  When ON, `daex asc` (including `daex asc web …` without a DAEX `.p8` key, or
  explicit `--profile`) reuses the computer's local `asc` profiles, OS Keychain,
  and Apple web sessions, and `getLocalWebSessionStatus` (`asc web auth status
  --output json` under `ASC_READ_ONLY=1`, 30 s cache) surfaces web-session
  expiry in Settings and `daex integrations status appstore`.

## The App Store Connect home

Once a team is connected, Settings shows that team's apps, read with DAEX's
pinned `asc` in the brain under `ASC_READ_ONLY=1` (asc refuses any write before
it is sent):

- `listApps` → `asc apps list --limit 50 --sort name`.
- `appStatus({ appId })` → `asc status --app <id>` (latest build, TestFlight,
  App Store version, App Review, Apple's `health` and `nextAction`) plus
  `asc builds list --limit 1 --fields iconAssetToken` for the app icon (an
  `https://*.mzstatic.com` URL, allowed by the renderer CSP). The app ID must
  be digits, so nothing else reaches asc's argv.
- Answers are cached for two minutes per team and app; at most three asc
  reads run at once. The renderer loads the list, then each card on its own
  with skeletons, and keeps the last answer for the window.
- `activity` → what `daex asc` shipped on this computer. After a successful
  run, `cliAsc.ts` classifies the command (`classifyAscActivity`: uploads,
  TestFlight sends, review submissions, releases, listing updates; never
  reads, `--dry-run` or plans) and appends one line, `{ at, kind, title, app, team }`
  (`team` is the issuer ID), to `<machine .ade>/app-store-connect-activity.jsonl`
  (`0o600`). At 200 lines the file is renamed to `.1` (replacing the older
  one) and a new one starts, so concurrent `daex asc` runs never lose a line;
  the page reads both. Only the kind, the `--app` value and the team are kept:
  never paths, keys or other arguments, and a team's page shows only that
  team's lines. The page merges it with what Apple reports (latest build
  uploaded, sent to TestFlight review, submitted for App Review).

## Surfaces

- **Brain domain `app_store_connect`** (`appStoreConnectService.ts`):
  `getStatus`, `connect`, `verify`, `disconnect`, `setWhere`, `setDefaultTeam`,
  `removeTeam`, `setProjectTeam`, plus desktop-local `setAllowLocalAscLogin`,
  `getLocalWebSessionStatus`, `appleIdStart`,
  `appleIdStatus`, `appleIdSubmitCode`, `appleIdSelectTeam`,
  `appleIdConfirmCreate`, `appleIdCancel`, `appleIdWarmSession`, and the home's
  reads `listApps`, `appStatus`, `activity`. All writes, `setAllowLocalAscLogin`,
  and Apple ID actions are user-only (`setAllowLocalAscLogin` and `appleId*` are
  also this-desktop-only); `connect`, `appleIdStart`, and `appleIdSubmitCode` are
  secret-bearing; `IPC.appStoreConnectCall` redacts `args`.
- **In-chat connect card**: leads with 1-click **Sign in with Apple ID** (also
  for a chat on another computer with the same account), a
  clean **Use .p8 key** tab with always-visible field labels, an **Open guided
  setup** button in the banner, and (strictly on the local desktop) the
  default-OFF **Use this Mac's/computer's local `asc` login** opt-in switch.
- **Settings › Integrations › Connect apps**: App Store Connect is pinned in
  **Popular** next to GitHub and Linear, and listed under **Apple apps**
  alongside Messages, Contacts, and other Apple apps.
- **Settings › Integrations › App Store Connect**: not connected, a stepper
  (Sign in → Verify → Choose team → Done) with "Use a .p8 key instead" as a
  quiet link (and offered again on errors where `suggestManualP8` says a key
  would help). Connected, the home (app cards, recent activity, prompts to
  ask an agent), the Teams card (add a team inline, default team, per-project
  team), "Connection details" folded away (Key ID, Issuer ID, which computers),
  and Disconnect apart at the bottom with a confirmation.
- **Every integration page** shares `IntegrationChrome.tsx`: the maker's
  banner carries only identity and status; the signed-in account and main
  actions sit on a solid bar under it (never over art); `IntegrationDetails`
  folds IDs away; `IntegrationDangerZone` holds the one destructive action.
- **Web client & iOS companion**: remote sync exposes the safe team & `.p8`
  commands (`getStatus`, `connect`, `verify`, `disconnect`, `setWhere`,
  `setDefaultTeam`, `removeTeam`, `setProjectTeam`, and the home's reads
  `listApps`, `appStatus`, `activity`) — never `appleId*`.
