# Web client

DAEX Web is DAEX in a browser: a static SPA on Cloudflare Pages at
`https://app.ade-app.dev` (`WEB_CLIENT_BASE_URL`; project `ade-web-client`,
deploy check `https://ade-web-client.pages.dev`). It reuses the desktop
renderer, and a `window.ade` adapter takes the place of the Electron bridge.
Build with `npm --prefix apps/desktop run build:webclient`.

Sign-in is required; there is no guest view. After sign-in the client shows:

- **Each connected computer of the account**, reached over DAEX Relay. The
  adapter sends remote commands, file requests and chat/terminal streams to
  that computer's brain.
- **DAEX Cloud**, always: one machine in every list. The account server
  (account-directory Worker) and the project's Git host answer resting
  reads without waking a cloud computer. An action (send, run a terminal, open a changed file, Git)
  wakes the lane's computer without the UI waiting.

A person with no computer of their own gets full DAEX on DAEX Cloud. An own
computer that is offline does not show in Work, Lanes or Home; an asleep cloud
computer is not offline, and its lanes and chats stay readable.

## First project on the web

With an empty project list, Focus Home selects **New project**. Send the
first prompt to name and create a project and open Work on DAEX Cloud.
[Private Git storage](../ade-cloud/README.md#private-project-storage)
works without GitHub when the account has access. **Connect GitHub** is
optional for setup. GitHub repositories and PRs still use GitHub access.

[Add project](../onboarding-and-settings/README.md#add-project) also lets
you publish a new project, browse GitHub or paste a URL. **Open local folder**
browses a connected computer. A local-only project needs its computer
online. The browser never clones onto its own filesystem.

## Account surveys

When analytics is enabled, `adapter/surveys.ts` and Desktop use the same
`shared/surveyPolicy.ts` bridge. The account server handles
`/account/surveys/offer` and `/account/surveys/event` without a project or
a running computer. It checks consent and PostHog's `surveys-real-users`
flag. Offers skip the first launch, expire after two minutes and share
seen survey IDs and a 21-day cooldown across Desktop and Web.

Web offers start with a rating or single-choice question. The server
validates answers, scrubs free text and forwards events to PostHog.
Account receipts use event IDs and keyed fingerprints to recognize
retries without storing the answer text.

## Source file map

Under `apps/desktop/src/renderer/webclient/` unless noted.

**Boot and shell**

- `main.tsx`: installs a pending `window.ade` before shared modules import,
  then mounts `shell/WebClientBoot.tsx`.
- `shell/WebClientBoot.tsx`: signed-out boot shell. Runs account bootstrap and
  IndexedDB privacy pruning directly against `WebClientEnvStore` without
  importing the sync client, `WebMachineSessionManager`, or workspace shell.
  Returning signed-in sessions preload `WebClientRoot`, the federated adapter,
  and `App` in parallel with `accountClient.bootstrap()`.
  It also reads the address each page load starts on: retired `/pair` and
  `/hub`, `/sign-in` and `/sign-in/return` (with `?continue=` for a computer's
  sign-in), `/account/callback`, `/open` and the app's own routes.
  A failed callback shows its reason on the sign-in card until the next try.
- `shell/WebClientRoot.tsx`: signed-in workspace host: the lease monitor, the
  federated adapter, the pending link, owned links. It has
  no cold sign-in screen; after a sign-out or an expired session it stays
  mounted and `LaunchGate` shows the card.
- `shell/appRoutes.ts`: `WELCOME_PATH`, the paths the mounted App owns and
  `isPlainStart`, which the boot shell and the workspace host share. A plain
  start (`/`, or `/work` with no query) keeps a stored link; any other route
  replaces it.
- `account/cloudApi.ts`: lazy-loaded DAEX Cloud server API client factory
  (`webAccountCloudApi`) backed by `accountClient.cloudApiTransport()`, kept
  out of `account/client.ts` so signed-out startup never pulls `cloudApiClient`
  or the full cloud contract.
- `lib/sitePromptArrival.ts`: a prompt typed on daex.dev, which arrives after
  the `#` (`shared/sitePrompt.ts`). `main.tsx` takes it off the address first.
  Only a page that daex.dev itself opened (`document.referrer`) may start its
  sign-in (within 10 minutes) and send it (within 24 hours) by itself; any
  other link only fills Home's box. It waits up to 7 days, belongs to the
  first account that signs in, goes with a sign-out, and is claimed once for
  all tabs. It always starts a new project, and a trusted one goes before any
  link, plan or GitHub return kept from earlier. `components/home/useSitePrompt.ts`
  puts it and its picks in Home's box and presses the box's own Send; a press
  before the picks are in waits for them. The DAEX Free Models question comes
  on Home, before the project is made. Never its words in analytics, logs or
  errors: `shared/sentry/scrub.ts` takes `daex_build=` out of every report.
- `shell/webRoutes.ts`, `pendingTarget.ts`, `linkStash.ts`,
  `ownedLinkResolution.ts`, `WebOwnedLinkBanner.tsx`, `cloudPlanLink.ts`,
  `githubCloudLink.ts`, `WebCloudPlanLink.tsx`: deeplinks and post-OAuth
  GitHub-to-cloud return state.
  `pendingTarget.ts` also keeps a page that has no deeplink target (Settings
  with its tab and card, `/bots`, `/activity`, Upstream) across the sign-in for
  10 minutes. `pendingPageOf` builds the kept path from known parts, so no other
  query or hash value is stored. A sign-out drops the kept link. An
  expired session or a change of account drops it too, unless another tab saved
  a newer one.
- `shell/ScreenShell.tsx`, `sessionLifecycleChrome.ts`: the startup/error frame
  and touch styling.
- `webclient.html`, `gate.css`, `apps/desktop/tailwind.gate.config.cjs`: the
  entry and its stylesheet.

**Account**

- `account/client.ts`: Clerk OAuth (code + PKCE); the session record in
  IndexedDB (`account/sessionStore.ts`) and startup `/cloud/bootstrap` seed
  cache (`account/bootstrapSeed.ts`). Account requests go only to exact
  trusted origins, with no browser credentials or referrer.
- `account/clerkFrontendApi.ts`, `clerkCaptcha.ts`, `useClerkSignIn.ts`: DAEX's
  own Clerk Frontend API client (instead of the ~570 KB SDK), Turnstile, and
  the card's steps including `/sign-in/return`.
- `account/leaseMonitor.ts`: a 30 s check; confirmed expiry, sign-out or an owner
  change disconnects and prunes account-owned trust.
- `account/projectChangeWatch.ts`: shared backoff watcher for `/account/projects/changes`
  that pauses on repeated auth/parse failures until sign-in or refresh.
- `github/directAdapter.ts`, `github/repositoryCreate.ts`: direct GitHub API
  reads, repo creation with `DAEX-Init` marker recovery, and rate-limit handling.
- `account/devTestSession.ts`: dev-only test sign-in.
- `linkStatus/main.ts`, `link-status.html`: the hidden `/link-status` page that
  `apps/web` frames.
- `linearReturn/main.ts`, `linear-return.html`: `/linear-return`, where Linear's
  sign-in ends. It loads nothing else of the app, reaches no server and hands the
  answer to the tab that started it
  ([Linear](../linear-integration/README.md#connecting-from-daex-web)).

**Sync client**

- `sync/client.ts`: the browser sync client (adoption, reconnect, commands,
  files, chat and terminal streams, project switch, invalidation). Terminal
  streams recover by byte offset; terminal input frames are acked and never
  change on retry. The project in front belongs to the browser
  (`ensureHostOnOwnProject`).
- `sync/connection.ts`: WebSocket lifecycle, staggered Happy Eyeballs dialing
  (300 ms stagger across direct and Relay candidates), DPoP, heartbeat, backoff. Transport
  open 8 s (3 s for a speculative direct route), authenticated hello 12 s, a
  75 s inbound watchdog. When the page comes back in front after 10 s or more,
  or the browser is online again, it dials at once and pings a quiet link
  (10 s to answer).
  Relay negotiates ready-v2 (`sync/relayReady.ts`).
  `hello_error.code` decides auth failures
  ([code table](../sync-and-multi-device/README.md#hello_error-codes-are-the-contract-the-message-is-not)).
- `sync/relayPolicy.ts`, `endpoints.ts`, `envStore.ts` (IndexedDB: pairings,
  device secret, key pair, per-machine catalogs), `dpop.ts`,
  `wireProtocol.ts`, `projectHostRecoveryStore.ts` (project-host readiness and
  **Fix connection**).

**Adapter** (`adapter/`)

- `index.ts`: installs the sync-backed `window.ade`; a project rebind drops
  subscriptions, clears caches and invalidates every domain.
- `federated.ts`: the hosted router. Sends each project call to the adapter of
  its exact machine + project binding; account-answered bindings get the
  account adapter. Persists the open bindings and surface per account.
- `runtimePinGuard.ts`: `assertWebRuntimePinRoutable` at every pinned member.
- `infra/commandCaller.ts` (descriptor-based dispatch, coalesced reads,
  write-invalidation), `infra/coalescingReadCache.ts`, `infra/invalidation.ts`
  (`TABLE_DOMAINS`), `infra/projectState.ts`, `infra/bootPriority.ts`,
  `infra/proxy.ts` (stand-ins for missing members).
- Namespaces: `agentChat.ts`, `personalChats.ts`, `lanes.ts`, `git.ts`,
  `prs.ts`, `files.ts`, `sessionsPty.ts`, `project.ts`, `app.ts`, `misc.ts`,
  `account.ts`, `accountSettings.ts` (session-fenced 15 s read cache, in-flight
  `GET` deduplication, and microtask-batched `PUT` writes via `itemResults`),
  `attention.ts`, `analytics.ts`, `providerAccounts.ts`,
  `macDesktop.ts`, `appControl.ts` (watch only), `githubStub.ts`,
  `linearSignIn.ts` (Linear's browser sign-in), `search.ts`,
  `remoteRuntime.ts`, `reconnectHold.ts`, `sessionLifecycleSupport.ts`
  (the lifecycle overlay is `renderer/lib/sessionLifecycleOverlay.ts`, shared
  with the desktop).
- DAEX Cloud: `adeCloudSyncClient.ts` (stand-in sync client answering through
  the account reader; never dials, polls or wakes), `cloud.ts`
  (`window.ade.cloud` from the account server), `cloudBilling.ts`.

**Workspace**

- `workspace/WebMachineSessionManager.ts`: machine sessions (Live,
  Reconnecting, Parked, Offline). At most `WEB_MACHINE_SESSION_LIMIT` (8) live
  clients; the next parks the least recently used.
- `workspace/webWorkspaceModel.ts` (`mergeWebMachines`, `webRecentProjects`),
  `machineIdentity.ts` (`machineCatalogKey`), `WebWorkspaceContext.tsx`
  (`useOptionalWebWorkspace`), `useWebChatsMachines.ts`.

**DAEX Cloud (shared with the desktop)**

- `apps/desktop/src/shared/adeCloud/binding.ts`: `adeCloudBinding(project)`
  (target `__ade_cloud__`, `ADE_CLOUD_MACHINE_ID`), `isAccountAnsweredPin`
  (true for it and for `cloud-saved:<machineKey>` pins).
- `apps/desktop/src/shared/adeCloud/accountReader.ts`
  (`createAdeCloudAccountReader`): reads from the account and Git host.
- `renderer/state/adeCloudTabs.ts`, `cloudSavedChats.ts`,
  `cloudSavedChatsSync.ts`, `savedChatHelpers.ts`, `cloudSavedTerminals.ts`, `adeCloudChatQueue.ts`,
  `adeCloudLaneWake.ts`, `ownComputers.ts`, `renderer/lib/cloudMachineWake.ts`,
  `renderer/components/app/useWebTabsFollowComputers.ts`.

**Reused renderer**

- `renderer/lib/webClientMode.ts` (`isWebClientMode`, `WEB_CLIENT_TAB_PATHS`),
  `renderer/lib/webZoom.ts`, `renderer/lib/adeAvailability.ts`
  (`isAdeAvailable`), `renderer/lib/backoffPoller.ts`,
  `renderer/lib/pageVisibility.ts`.
- `renderer/components/onboarding/LaunchGate.tsx`, `WebSignInGate.tsx`,
  `ClerkSignInPanel.tsx`: the web gate and card.
- `renderer/components/app/ConnectionsPanel.tsx` (hosted mode),
  `ProjectHostRecoveryScreen.tsx`, `AppearanceRoot.tsx`.
- `renderer/components/settings/WebScopePill.tsx`: each Settings section's
  scope on the web.

**Build and host**

- `apps/desktop/vite.webclient.config.ts`: the build (writes
  `apps/desktop/dist/web-client`) and dev-server proxies. Uses
  `vite.webclientBootChunks.ts` (static-closure signed-in `webclient-app-boot`
  chunk with a `generateBundle` check that signed-out chunks never reach it;
  a root file that moved fails the build),
  `vite.phosphorPrune.ts` (shared with the desktop Vite build to strip unused
  `light`/`thin` Phosphor SVG variants), and explicit `webclient-boot` /
  `webclient-gate` / `webclient-sync` chunk groups.
- `apps/desktop/scripts/check-webclient-entry.mjs`: the first-load guard (no
  eager Monaco/graph/terminal/Markdown chunks; entry <= 1000 KB, and <= 900 KB in
  CI's `build` job, so pull requests that each pass are unlikely to block a
  deploy together). Over the limit, it prints the largest startup modules and packages and the
  imports that bring each one in (`vite.startupReport.ts`).
- `webclient/public/_headers` (CSP, caching), `_redirects` (SPA fallback),
  `_worker.js` + `_routes.json` (a removed chunk 404s with `no-store`, and
  `lib/staleChunkReload.ts` performs one immediate reload plus one bounded
  25 s delayed edge-propagation retry from explicit foreground recovery
  boundaries—`WebClientBoot`, `WebClientRoot`, `RendererErrorBoundary`, active
  `PageErrorBoundary`, `ContainedRenderBoundary`—never from global
  `vite:preloadError` or `unhandledrejection`, while `SilentErrorBoundary`
  isolates ambient/post-boot idle overlays so background chunks after a deploy
  cannot reset an active workspace).
- `apps/desktop/src/renderer/public/scene-frame.html`: the page chat scenes load
  in.

**Machine side**

- `apps/ade-cli/src/services/sync/syncHostService.ts`,
  `syncRemoteCommandService.ts`, `syncPairingStore.ts`, `syncDpop.ts`,
  `syncCloudRelayStore.ts`, `syncTunnelClientService.ts`,
  `syncHostRecovery.ts`, `brainProjectActionsSyncHandler.ts`;
  `apps/tunnel-relay/` (the relay Worker).
- `apps/account-directory/src/directory.ts`: machine register, list, delete.

## Gotchas

- **Every project call goes to its exact binding.** A call that passes a pin
  keeps later callbacks on that project. A new web adapter method that acts on a
  chat, lane or terminal takes the pin, like the desktop preload.
- **A runtime pin the adapter cannot route must throw.** One adapter is one
  machine and one project. Only a pin for this adapter's machine *and* project
  runs unpinned; a `kind: "local"` pin throws. The machine match compares
  `pin.targetId` with `client.getStatus().selectedEnvId`, never a split binding
  key. DAEX Cloud and `cloud-saved:` pins never reach the guard.
- **A missing `window.ade` member is a stand-in, not `undefined`.**
  `withFallbackProxy` (`adapter/infra/proxy.ts`) returns a callable that
  rejects with `AdeUnavailableError` (an `on*` member returns a no-op). It is
  truthy, so feature checks use `isAdeAvailable(window.ade?.ns?.method)`.
- **Remote-command descriptors are the host's authority.** A method runs only
  when the host lists the action in `hello_ok.features.commandRouting.actions`;
  a write with no descriptor throws `UnsupportedRemoteCommandError`.
- **An account-wide call goes to any connected computer.** With no computer in
  front (Home), or on a tab the account answers, `federated.ts` sends
  `ACCOUNT_WIDE_MEMBERS` and `appStoreConnect.*` to one that is connected. With
  none, App Store Connect says that it needs a computer online.
- **The browser has no DAEX database.** It sends `dbVersion: 0` with
  `invalidationOnlyV1` and `compactInvalidationV1`; the host replays no CRR rows
  and sends only table hints (capped at 16 KB). A host that does not confirm
  both is closed with update guidance.
- **The hosted page cannot dial `ws://`** (mixed content). New connections use
  Relay; a pre-account environment may keep a verified `wss://` route.
  `ws://127.0.0.1` is local development only.
- **Connection liveness is what the app sees.** Keep the 75 s inbound watchdog,
  and keep transport-open and hello deadlines apart.
- **A cloud computer that announces `cloud_rest` is not redialed.**
  `WebMachineSessionManager` frees its slot, shows it asleep and looks again
  after 2 s, 15 s and 90 s (the server can refuse the sleep). Every other
  `goingAway` reason redials by itself.
- **Signed-out boot loads no workspace code**: only `window.ade.account` and
  the lazy `WebSignInScreen`. So `adapter/account.ts` stays small, and the
  account settings store is in `adapter/accountSettings.ts`. A shared module the
  startup code imports (error reporting, `shared/sentry/`, above all) must not
  import a feature's contract for one constant. Gate code reads theme values through
  `state/appearanceStore.ts` until `appStore` loads. A component drawn before
  the workspace loads must be in `tailwind.gate.config.cjs`'s `content`, and its
  rules in a partial both stylesheets import. `loadAppStylesheet()` must come
  first. Numbers: `docs/perf/macos-baseline.md` (`npm run bench:webclient`).
- **Two Clerk facts.** The Clerk OAuth app's consent screen must stay off.
  `clerkFrontendApi.ts` reads Clerk's shapes defensively; after a Clerk API
  version change, sign in for real on the development instance
  (`+clerk_test@example.com`, code `424242`).
- **IndexedDB holds the refresh credential, pairings, DPoP keys and catalogs.**
  Cleared site data means a new sign-in and adoption. Keep multi-store privacy
  cleanup in one transaction.
- **Optimistic lifecycle state must expire.** A `SessionLifecyclePatch` retires
  by reconcile, reject or TTL; a host no-op must not show as applied.
- **Analytics is on by default and honours a browser opt-out.** The host's
  per-socket consent bit starts off, so each connection resends the preference;
  a failed opt-out ack closes the connection.
- **The phone pairing payload stays a URL fragment** (`shared/pairingQr.ts`,
  never the PIN).
- **The relay is transport, not cloud state**, and can read the frames it
  carries.
- **Build output shape**: `_headers`, `_redirects`, `_routes.json`, `_worker.js`
  and `index.html` sit directly in `apps/desktop/dist/web-client`.

## Account connection and auth

1. Boot shows only the sign-in card. The card signs the browser in to Clerk
   (email code, Google, GitHub or Apple), then DAEX Web's OAuth PKCE sign-in
   completes at once.
2. The browser loads the account directory and Home; a returning browser paints
   recents from saved catalogs and dials the last-active machine after first
   paint.
3. Selecting a computer captures the account-session generation, gets a fresh
   token and dials only the directory-verified `wss://<relay>/connect/<machineKey>`.
4. `client.ts` makes a non-extractable P-256 key pair and adopts the machine;
   the runtime returns a per-device secret. It is saved only if the session
   generation is unchanged, so a late reply after sign-out cannot recreate
   trust.
5. Reconnects send a paired `hello` with the secret and a DPoP proof (plus a
   fresh account proof on Relay). A direct route never carries the bearer.
6. Sign-out closes Relay sockets, removes account-owned environments and the
   other account's catalogs, and marks the next sign-in to ask for an account.

- **Where the bearer goes**: only to Clerk's token endpoint, the trusted
  directory origin and a directory-advertised `wss://` relay endpoint with the
  exact `/connect/<machineKey>` path. Never in a query, log or browser storage.
- **Directory rows**: `online` is a 90 s presence lease; a row with a verified
  Relay endpoint stays selectable after it lapses. A 401 forces one token
  refresh; only a second 401 or 403 is `auth_expired`.
- **`/sign-in` for a computer**: the desktop and `daex login` open
  `/sign-in?continue=<authorize URL>` (`buildWebClientSignInUrl`). It accepts
  only this client's issuer, client id and an `http://127.0.0.1` redirect.
  Deploy DAEX Web before a desktop build that opens it.
- **`ade_signed_in` cookie** on `.ade-app.dev` (no token, 30 days) tells
  `apps/web` to send a signed-in visitor to DAEX Web; a contract with
  `apps/web/index.html`. daex.dev can't read it: once a browser opened DAEX Web
  from there, `daex.dev/` asks `ade-app.dev/?from=daex.dev`.
- Self-hosted builds set `VITE_ADE_CLERK_ISSUER`,
  `VITE_ADE_CLERK_OAUTH_CLIENT_ID`, `VITE_ADE_ACCOUNT_DIRECTORY_URL` and
  optionally `VITE_ADE_ACCOUNT_RELAY_URLS`; the Worker's `WEB_CLIENT_ORIGIN`
  must be the exact origin.

## Transport

| Transport | Endpoint | Hosted page |
|---|---|---|
| Relay | `wss://<relay>/connect/<machineKey>` | yes (every new connection) |
| Saved direct | `wss://...` | yes (pre-account environments only) |
| Local dev | `ws://127.0.0.1:<port>` | no (`http:` pages only) |
| LAN / Tailscale | `ws://...` | no |

Relay uses `ready=2`: no hello before `accepted` then `ready`; a Worker that
does not answer v2 in time gets a fresh legacy socket.

## Data strategy: no local DB

Project reads are live round-trips to the binding's machine. A saved copy may
show first, but the machine is always asked behind it.

- **Caches are hints**: reads and file lists use a 3 s coalescing cache; PRs
  read one `prs.getMobileSnapshot`. A write clears its namespace.
- **Session lists** (`adapter/sessionsPty.ts`, `infra/sessionListAnswer.ts`) send
  the signature of the list the page holds. The computer answers "unchanged", the
  changed rows, or the full list; an older one sends the full list. While the
  link is down the held list answers, until a write or an invalidation.
- **Invalidation**: `infra/invalidation.ts` maps tables to domains; the debounce
  starts at the first hint, so steady activity cannot postpone a refresh. A
  project switch on the same socket refreshes only the project it opens, once
  and before the switch resolves; the other projects' adapters stay quiet. Real
  hints and reconnects still reach every adapter.
- **Chats**: a chat opens on a 128 KiB tail; older pages load on demand. At most
  eight chat streams. The host holds live events while it captures a
  `chat_subscribe` snapshot, so none arrive early or get lost.
- **Opening a chat** follows it first and reads its history second. The
  snapshot of that first follow is 16 KiB, because the read brings the same
  rows. The computer answers both at the same time, so the page compares them:
  a snapshot that starts after the read's last row gets the full 128 KiB one.
  So does a read that fails, and a reconnect that cannot resume.
- **Terminals**: recovery by byte offset; a full snapshot replaces the buffer.
- **Activity** reads the push relay directly (`adapter/attention.ts`), fenced to
  the snapshot owner.
- **GitHub status** is not read on every connection change (headless discovery
  can touch git, `gh` and the Keychain).
- **Browser storage** holds only UI state, pairings and the catalog paint cache
  (8 machines, 24 projects each, pruned by owner at boot), plus browser-only
  preferences (`adapter/infra/localState.ts`), saved chat rows
  (`state/cloudTranscriptDiskCache.ts`, secrets removed) and the saved lists
  below.
- **Saved lists, one account at a time** (`sync/domainCache.ts`, IndexedDB).
  The Work and lane rosters, the PR list and chat summaries show from the last
  visit, then the machine's answer replaces them. A browser can be shared, so
  each row names its account: a sign-out clears the store in every open tab,
  another account's rows are deleted at boot, and nothing is saved while
  signed out. Rows expire after seven days; 200 rows or 12 MB at most, per tab
  until the next load. Only the machine's own answer is saved, never an
  "unavailable" fallback. A dialog that reads a list once waits for the machine
  (`adapter/infra/domainReads.ts`, `SavedListOptions`).
- **No other saved lane lists.** The desktop's lane copies stay off here: no
  tab's lane list (`state/persistedLaneCache.ts`) and no copy of other
  machines' lanes (`state/crossMachineLaneMemory.ts`); any an older build left
  are dropped. Account copies made through `accountScopedCopy` live in memory
  only here. On a sign-out or a change of account the in-memory caches of
  other machines' data are dropped as on the desktop
  (`state/accountOwnedCaches.ts`).
- **Unchanged lists are not sent again.** `lanes.list` and `prs.list` take
  `conditional` and `ifNoneMatch`; the machine answers `notModified` when its
  signature is the same. An older machine ignores both and sends the full list.
- **A switch keeps the socket** when the machine has
  `features.projectSwitchInPlaceV1`: the client waits for
  `project_host_changed`, then moves. Without the feature, or with no answer in
  time, it dials again. A `project_host_changed` with no request id means the
  socket moved to another project's host: requests in flight fail at once, and
  chats of other projects (Scout chats too) subscribe again.
- **Back in front**, a quiet link is tested first. After three seconds hidden
  the page reads its open chats again from their last row (`onResync`). A
  machine with no connection is dialed after ten seconds hidden, or at once
  when the network returns.
- **A project switch shows only the front project.** The desktop keeps parked
  project surfaces and their Lanes and PRs pages mounted; the web client
  renders only the project in front (`App.tsx`), so a switch back mounts the
  page again and paints from the in-memory caches. A switch starts at once
  from the catalog the page already holds; an answer to an older switch binds
  nothing (`adapter/project.ts`).
- Sub-protocols: `command`, `file_request`, `chat_subscribe`,
  `terminal_subscribe`, `project_catalog` / `project_switch_request`, and
  personal chats with `chatScope: "personal"`.

## API keys on Home and in projects

For account-wide Cloud key reads, `accountKeyHosts.ts` uses an existing
connection. It keeps the computer that answered when possible, trying
personal computers before awake Cloud computers on a fresh read. With
no connected computer it asks the person to connect one. Reading settings
never wakes a sleeping computer.

The key editor binds changes to the account and computer that opened it.
An account change hides the old key details. A change of computer can
require reopening the sheet. A save already sent may finish on its original
computer, but its completion cannot start sign-in for another account.
Project-specific commands keep their project even when an account read
can use another available project on the same computer.

A failed sign-in refresh can leave computer names on screen. The picker
waits for a confirmed directory read before offering keys that depend on
a computer's sharing settings. A late reply from an earlier session or
an older request cannot replace a newer result.

<a id="ade-cloud-reads"></a>

## DAEX Cloud reads

A hosted project binds to DAEX Cloud when no own computer with a copy is online
(`openAdeCloudProject`). Opening a tab whose copy is on a sleeping cloud
computer never wakes it: `openProject` asks the account server and binds to the
repository's DAEX Cloud tab, which moves to the copy when the computer is back
(`useAdeCloudTabFollowsCopy`; if that move fails, the tab stays on DAEX Cloud
and no banner shows). A sleeping cloud lane is read through a
`cloud-saved:<machineKey>` pin. Both are account-answered:

| Surface | Source while the computer sleeps |
|---|---|
| Work: chats, subagents | saved chats (`/cloud/chats`), nested by parent |
| Work: CLI sessions, shells | saved copies (`/cloud/sessions`) |
| Lanes | the project overview (`/cloud/projects/overview`) |
| Files | DAEX account reader or GitHub at the lane's branch, read-only ([files](../files-and-editor/README.md#with-no-computer-awake)) |
| PRs | GitHub projects only, with the account's sign-in ([PRs](../pull-requests/README.md#with-no-computer-awake)) |
| Git panel, History | the saved Git summary (`/cloud/git`) and commits from the project's Git host |
| Linear, Jira | the account server |
| Search | online computers with `search.query`, plus Work rows already loaded |

- The account reader answers `lane.list` / `session.list` /
  `chat.listSessions` with `[]` (the saved slices supply them, so nothing shows
  twice). Any unsupported call refuses with `ADE_CLOUD_NEEDS_LANE_SENTENCE`,
  never empty. Reads are coalesced for 15 s; failures are not kept.
- **Sending to a sleeping or deleted cloud chat** goes to the account queue
  (`POST /cloud/chats/:machineKey/:chatId/messages`, with `clientSendId`). The
  server wakes the computer, which sends it once. The composer frees at once;
  failed messages stay with the server's sentence (`useAdeCloudChatQueue`).
- **History from the saved copy**: a cloud chat's older turns may exist only in
  its saved copy, so a history cursor can name that copy
  (`savedCopyHistoryCursor`) and keeps reading it after the computer wakes.
- Saved chats sync page by page (500 a page, at most 10). An older server
  answers new routes with 404 and the client falls back.
- `window.ade.cloud` (`adapter/cloud.ts`) reads plan, hours, disk and computers;
  a failed computer list sets `computersUnread`, so no computer counts as
  deleted. Lane delete, free and size stay desktop-only.

## Tabs and machines

- Checkouts of one repository share one tab; with copies on several machines
  the machine is a selector inside the tab.
- **A computer that leaves never closes a tab** (`useWebTabsFollowComputers.ts`):
  after the 30 s reconnect hold (`reconnectHold.ts`) plus 3 s, each tab moves to
  a copy on another connected computer, else to DAEX Cloud for hosted repos, and moves back when
  the computer returns.
- A `background` connect (a repository tab joining every computer with a copy)
  never parks another machine and skips one the person disconnected.
- Home lists the account's projects (`useHomeAccountProjects.ts`) plus the
  machines' catalogs. With no own computer, Home shows "Get started with DAEX"
  (`GetStartedCard.tsx`), a post-GitHub-connect cloud launch confirmation card
  (`GithubCloudReadyCard`), and - when `machines.length === 0` - a DAEX Desktop
  download option (`DesktopDownloadCard`).
- Updating another machine works through `machine.updateAndRestart` /
  `machine.updateImpact`; an older brain reports
  `capabilities.remoteUpdate: false`.

## Deeplinks

- `buildWebClientUrl` (`shared/webClientUrl.ts`) builds on the shared grammar;
  `parseOpenTarget` (`shell/webRoutes.ts`) maps `/open?...` to app routes. A
  `lane-share` link maps to `/shared?grant=<id>`.
- The target waits 10 minutes in localStorage (`PENDING_TARGET_TTL_MS`), so it
  survives sign-in.
- **Owned links** (with `accountMachineKey` and `projectId`) resolve in
  `shell/ownedLinkResolution.ts`: find the machine, connect, match the project,
  open it, check the chat or lane exists (`OWNED_LINK_CHECK_MS`, 3 s; no answer
  opens anyway), navigate. Failures show one banner (`WebOwnedLinkBanner.tsx`).
  A chat link takes the shared saved-chat route (`resolveChatLink` ->
  `openOnMachineOrSavedCopy`), as Activity rows do: a machine the account
  doesn't list online is asked of the account first, so a deleted computer's
  chat opens from its saved copy on the repository's DAEX Cloud tab, and with
  no copy the banner says the computer is gone (never "isn't in your
  account"). A failed account read says DAEX couldn't check the computer, with
  Try again. The saved copy opens through the app's own account-project route
  (`adapter/savedChatOnWeb.ts`, `adapter/appNavigation.ts`, which holds a route
  asked before the app listens), with its toast and Retry when the copy never
  lists.
- **DAEX Cloud plan links**: `/?cloudPlan=<free|plus|pro|max>` and Stripe's
  `/?cloudReturn=...` open Settings > DAEX Cloud at Plans. A paid plan starts
  checkout only when `GET /cloud/access` admits the account and it has no paid
  plan.
- Entry points: `daex link ... --web`, "Open in web" in the lane and session
  context menus. The website's `/open` page forwards the query unchanged
  ([Deeplinks](../deeplinks/README.md)).

## Deploy and ops

```bash
npm --prefix apps/desktop run build:webclient
npx wrangler pages deploy apps/desktop/dist/web-client --project-name ade-web-client
npm --prefix apps/desktop run dev:webclient    # Vite on port 5174
```

- The dev server proxies account routes and the push relay
  (`VITE_ADE_ACCOUNT_DIRECTORY_URL=http://localhost:5174`,
  `VITE_ADE_PUSH_RELAY_URL`; `ADE_DEV_DIRECTORY_PROXY_TARGET` /
  `ADE_DEV_PUSH_RELAY_PROXY_TARGET` retarget them).
- **Dev test sign-in**: start the dev server with
  `ADE_DEV_TEST_SESSION_FILE=<path>` (a Clerk session for a **test** account,
  never the owner's); the page signs in through `GET /__ade_dev/session-token`
  (loopback only, `no-store`, absent from `vite build`).
- Run the Pages worker locally with `npx wrangler@4 pages dev
  apps/desktop/dist/web-client`.
- After deploy: the SPA serves with `_headers`' CSP, immutable `/assets/*` and
  `no-cache` on `/`; a signed-out visit shows only the sign-in card; sign-in
  returns to `/account/callback` and leaves no token in the address bar;
  `/open?type=lane&id=<uuid>` parses; `/pair` and `/hub` land on Home;
  `/linear-return` says "Nothing to finish here".

### Recovery after a web deployment

A tab can still request a previous build's assets after a deploy. The worker
returns a 404 for those missing files. An optional feature such as a survey
can fail to load without interrupting the workspace. Global import errors no
longer reload the page.

Required routes and startup code still use bounded reloads. The boot code
records stylesheet preload failures because Vite can treat a failed download
as already loaded. For actions such as Rename that load code on click, the app
offers a Reload button. An offline user gets a prompt to reconnect.

The hosted app also preloads the launch gate and publishes the current account
before rendering the workspace. Desktop keeps the same gate mounted when the
first project opens.

Run the following commands with Node 24+ and Chrome or Chromium installed.
Set `CHROME_PATH` if the browser is in a custom location.

```bash
npm --prefix apps/desktop run build:webclient
node scripts/perf/web/post-deploy-reset.mjs --assert
```

The harness uses a temporary browser profile, a synthetic account and a local
server. It checks that background failures leave the workspace mounted, that
a missing route or stylesheet can recover, and that signing out removes the
workspace. Its timings include simulated network delays.

### Reopening a workspace

When a network outage interrupts startup, the web client remembers the
project or Chats destination in the current tab for one more load. A different
route on that load takes precedence and consumes the retry. Closing the tab,
disconnecting the machine or signing out cancels it. A link that identifies
only an account project waits for the directory to identify a specific copy.
If opening that copy fails, opening the same checkout manually can still
complete the link. A different machine or account cannot consume it.

## Known limitations

- No OS notifications, web push, external editors, Finder reveal, native
  directory picker, local shell or file drop.
- No DAEX browser or computer use; App Control is watch-only. The iOS Simulator
  needs a Mac host.
- No file watcher; file changes come from invalidation.
- Passwords show only a notice; open DAEX desktop or the iPhone.
- Sign-ins to services, in Settings on this page:

  | Service | A computer online | No computer online |
  |---|---|---|
  | GitHub | the account's GitHub App; a token only in the desktop app | the same |
  | Linear | browser sign-in, an API key and Disconnect | status and reads |
  | Jira | connect and disconnect; create, edit, comment on and move issues | status and reads |
  | App Store Connect | connect, check and disconnect, through any connected computer | says that it needs one |
  | OpenCode, MCP servers | only in the desktop app | the same |

  A Linear or Jira change goes to the computer that Settings shows, or to another
  online computer with the project (`adapter/connectionWrites.ts`). A computer
  whose own command policy does not let a browser do it is an older DAEX: the page
  dims the control and says to update it (`lib/changeBlocked.ts`), and nothing is
  sent. After a lost answer the page reads the connection again.

  An agent's connect card in a chat takes a Linear, Jira or GitHub key here too:
  the chat's computer checks and saves it.
- Lane delete, size and freeing a cloud computer stay in the desktop app.
  Moving a lane or chat onto DAEX Cloud is not built; owner lane sharing is
  desktop-only (`laneShare.*` answers `lane_share_desktop_only`), the guest side
  works ([lane sharing](../lanes/lane-sharing.md)).
- Browser trust is per browser profile.

## Cross-links

- [Sync and multi-device](../sync-and-multi-device/README.md): protocol,
  pairing, DPoP, relay.
- [Remote runtime](../remote-runtime/README.md),
  [Personal chats](../personal-chats/README.md),
  [Tunnel relay](../../../apps/tunnel-relay/README.md).
