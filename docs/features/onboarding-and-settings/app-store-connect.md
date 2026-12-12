# App Store Connect

App Store Connect supports one or more Apple Developer team API keys (`.p8`) per
DAEX account, with 1-click **Sign in with Apple ID** onboarding on desktop and
per-project team binding. Agents use keys through `daex asc …` and never see
them.

## The vault contract

All teams live in one account vault item (`shared/appStoreConnect.ts`), keeping
100% backwards compatibility with single-key readers and the cloud release
builder:

- scope `all`, kind `integration`, key `appstore`.
- Top-level JSON ALWAYS holds the default team:
  `{ keyId, issuerId, privateKeyPem, keyName?, teamName?, verifiedAt? }`.
- When multiple teams or per-project bindings exist, the same JSON item adds
  `teams?: AppStoreConnectTeamCredential[]` and
  `projectTeams?: Record<string, string>` (project scope key → team `issuerId`).

Which computers receive the vault item is controlled by its computer scope
(`where`). A computer outside it receives no value ("withheld"), so `daex asc`
there stops before downloading `asc`, and status reports "Off on this computer".
A signed-out computer keeps its keys in its own encrypted credential file
(`app-store-connect`), never synced.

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
3. If `availableProviders.length > 1`, prompts the person to pick their team.
4. Checks `asc web api-keys list --output json`: if an active `"DAEX"` team key
   already exists, warns and lets the person either create a fresh key or switch
   to the `.p8` tab with the Key ID prefilled.
5. Mints an `ADMIN` team key via `asc web api-keys create`, verifies it with
   `asc apps list --limit 1 --output json`, saves to the encrypted vault, and
   wipes `<tmp>` in `finally`.

## Running `daex asc`

- Multi-team selection: `--team <name|issuerId>` / `DAEX_ASC_TEAM` wins, then
  the current project's bound team in `projectTeams`, then the default team.
- Standard REST API subcommands receive a short-lived ES256 JWT via
  `ASC_BEARER_TOKEN_COMMAND` (`ascChildEnvWithBearerToken`) so the raw `.p8`
  key never enters the child environment. Commands that need the raw key
  (`xcode`, `signing`, `publish`, `distribute`, `auth`, `web`, `--watch`/`--wait`)
  receive `ASC_PRIVATE_KEY` inside an ephemeral config directory wiped on exit.
- On first use in a git project, `ascProjectSkills.ts` non-blockingly syncs an
  allowlist of non-conflicting MIT skills from pinned
  `rorkai/app-store-connect-cli-skills` into `<project>/.daex/skills/` with a
  3-line DAEX preamble and `info/exclude` entries.

## Surfaces

- **Brain domain `app_store_connect`** (`appStoreConnectService.ts`):
  `getStatus`, `connect`, `verify`, `disconnect`, `setWhere`, `setDefaultTeam`,
  `removeTeam`, `setProjectTeam`, plus desktop-local `appleIdStart`,
  `appleIdStatus`, `appleIdSubmitCode`, `appleIdSelectTeam`,
  `appleIdConfirmCreate`, `appleIdCancel`. All writes and Apple ID actions are
  user-only; `connect`, `appleIdStart`, and `appleIdSubmitCode` are
  secret-bearing; `IPC.appStoreConnectCall` redacts `args`.
- **In-chat connect card**: leads with 1-click **Sign in with Apple ID** plus a
  clean **Use .p8 key** tab with always-visible field labels and an **Open
  guided setup** button in the banner.
- **Settings › Integrations › Connect apps**: App Store Connect is pinned in
  **Popular** next to GitHub and Linear, and listed under **Apple apps**
  alongside Messages, Contacts, and other Apple apps.
- **Settings › Integrations › App Store Connect**: leads with Apple ID sign-in,
  collapses manual `.p8` underneath, hides any team switcher for single-team
  users, and shows Teams + per-project team binding when >1 team is connected.
- **Web client & iOS companion**: remote sync exposes the safe team & `.p8`
  commands (`getStatus`, `connect`, `verify`, `disconnect`, `setWhere`,
  `setDefaultTeam`, `removeTeam`, `setProjectTeam`) — never `appleId*`.
