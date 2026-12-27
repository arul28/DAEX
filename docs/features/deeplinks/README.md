# Deeplinks

One URL contract lets every DAEX surface (desktop, iPhone, web client, site)
and outside tools (GitHub PR bodies, Linear, Slack) point at the same lane,
chat, file, commit, artifact, branch, PR, Linear issue, automation run or
Settings card.

- **New links are `daex://`** (`BRAND.LINK_SCHEME_FOR_NEW_LINKS`; iOS
  `Brand.linkSchemeForNewLinks`), including links forwarded to a phone or
  another computer.
- **`ade://` opens forever.** The desktop registers both schemes
  (`build.protocols` in `apps/desktop/package.json`; the handler claims every
  scheme in `ADE_DEEPLINK_SCHEMES`), iOS lists `ade`, `daex`, `ade-beta`,
  `daex-beta` (`Brand.linkSchemes`), and every parser accepts both.
- **Minting `daex://` is safe because of the launch gate**: the account server's
  minimum version (`GET /client/minimum`, `shared/clientUpdateGate.ts`, iOS
  `ClientUpdateGate.swift`) forces an `ade://`-only app to update. Builds up to
  v1.2.130 predate the gate and cannot open `daex://`.
- **The HTTPS form** is `https://ade-app.dev/open?type=…`
  (`ADE_DEEPLINK_HTTPS_HOST`; the open host has not moved to daex.dev).
  `app.ade-app.dev/open` (the web client's own form) is accepted too.

Both forms parse to the same `AppNavigationTarget` and dispatch through
`IPC.appNavigate`:

```
daex://lane/<uuid>
daex://session/<id>[?lane=<lane-uuid>&event=<seq>&offset=<bytes>]
daex://file/<repo-relative-path>[?line=<n>&lane=<lane-uuid>]
daex://commit/<sha>[?lane=<lane-uuid>]
daex://artifact/<artifact-id>
daex://repo/<owner>/<repo>/branch/<branch>[?pr=<n>]
daex://pr/<owner>/<repo>/<number>
daex://linear-issue/<ADE-123>[?branch=<branch>]
daex://automation-run/<rule-id>/<run-id>[?session=<chat-id>]
daex://settings/<page-or-card-id>[?project=<ap_…>]
daex://bot/<scout-id>
daex://call/bot/<scout-id>
daex://call/session/<id>[?lane=<lane-uuid>]

https://ade-app.dev/open?type=lane&id=<uuid>
https://ade-app.dev/open?type=session&id=<id>[&lane=…&event=…&offset=…]
https://ade-app.dev/open?type=pr&repo=<owner>/<repo>&number=<n>
https://ade-app.dev/open?type=bot&id=<scout-id>
https://ade-app.dev/open?type=call&bot=<scout-id>
https://ade-app.dev/open?type=call&session=<id>[&lane=…]
(… the same shapes with type=file|commit|artifact|branch|linear-issue|automation-run|settings|lane-share|bot|call)
```

Lane, session, commit and artifact links also carry a portable **envelope**
(`repo`, `branch`, `pr`, `linear`); chat, lane and PR links carry **ownership**
(`accountMachineKey` + `projectId`; a chat outside any project carries
`accountMachineKey` alone).

## Source file map

- `apps/desktop/src/shared/deeplinks.ts` — the one builder and parser (main,
  renderer, CLI, the web `/open` route): `buildDeeplink`, `parseDeeplink`,
  `looksLikeAdeDeeplink`, `describeTarget`, `DeeplinkTarget`, `DeeplinkEnvelope`;
  all validation lives here.
- `apps/desktop/src/shared/githubRemote.ts` — the one GitHub remote parser.
- `apps/desktop/src/shared/adeDeeplinkFooter.ts` — the "Open in DAEX" footer for
  PR bodies and Linear attachments (idempotent `<!-- ade:link v=1 … -->`
  markers).
- `apps/desktop/src/shared/types/core.ts` — `AppNavigationTarget`,
  `AppNavigationRequest`, `AppNavigationResult`.
- `apps/desktop/src/main/services/deeplinks/protocolHandler.ts` — registers both
  schemes, the single-instance lock, `open-url` / `second-instance`, buffering
  before `whenReady`, `handleDeeplinkUrl` (also used by `deeplinks.open`), logs
  to the machine logger.
- `apps/desktop/src/main/services/deeplinks/ownerAwareNavigation.ts`,
  `localProjectResolution.ts`, `projectNavigationWindowSelection.ts` — owned
  routing (including `resolveMachineHintChatNavigation` for a session link with
  only a computer), resolving a link's project on this machine, picking the
  window.
- `apps/desktop/src/shared/chatLocateAnswer.ts` — reads a `chats.locate`
  answer (found, missing, or in Recently deleted) for desktop main and the CLI.
- `apps/desktop/src/main/services/projects/repoProjectResolver.ts` —
  `project.findForRepo` (git origin from `.git/config`, cached by mtime).
- `apps/desktop/src/renderer/components/app/App.tsx`
  (`AppNavigationBridge.dispatchTarget`), `InboundDeeplinkModal.tsx`,
  `renderer/lib/otherMachineNavigation.ts`, `renderer/lib/accountProjectForRepo.ts`,
  `renderer/lib/linkOwnership.ts`,
  `renderer/components/terminals/pendingSessionAnchors.ts`.
- `apps/ade-cli/src/commands/deeplinks.ts` — `daex open`, `daex link`,
  `daex linear install`; `apps/ade-cli/src/cliChatLocate.ts`
  (`linkOwnershipForMatches`) and `services/projects/localLinkOwnership.ts` —
  where a `daex link session` link opens.
- `apps/web/src/app/pages/OpenPage.tsx`, `apps/web/api/open.ts` (OG rewrite),
  `apps/web/worker/index.ts`, `apps/web/api/device.ts`.
- iOS: `App/DeepLinkRouter.swift`, `Views/Lanes/LaneDeeplinkHelpers.swift`
  (minting), `Views/Deeplinks/SendToMacCard.swift`,
  `Services/DeviceSignInApproval.swift`, `Views/Account/DeviceSignInApprovalSheet.swift`;
  Universal Links via `applinks:ade-app.dev` and
  `apps/web/public/.well-known/apple-app-site-association` (`/open*`, `/pair*`,
  `/device` with a `user_code`).
- `apps/ade-cli/src/services/sync/syncRemoteCommandService.ts`,
  `syncHostService.ts` — the `deeplinks.open` sync command (Send to your Mac).

## Gotchas

- **Mint with `buildDeeplink`, accept both schemes.** Never hand-write `ade://`
  or `daex://`; check `ADE_DEEPLINK_SCHEMES`. iOS still routes internally on
  `ade` (`withADEScheme`); its sign-in callbacks stay `ade`.
- **Send-to-Mac goes to the paired host's project** window or tab, never the
  focused window.
- **Register the protocol handler before `app.whenReady()`**, or cold-start URLs
  are lost.
- **Validate before dispatch**, even for "trusted" callers (Linear's templates
  can produce empty strings).
- **Use the HTTPS form where previews matter**; `daex://` where DAEX is surely
  installed.
- **A Linear hand-off has no repo**: the desktop opens the Linear pane in the
  active project, or a setup modal with none open.
- **Branch links are the portable lane form**; a receiver without the lane
  imports the branch as a new lane.
- **The PR footer uses only `<p>`, `<img>`, `<a>`, `<strong>`.**
- **Never stamp `projectRoot`** on a link (it leaks the username and layout);
  `projectId` is the canonical `deriveProjectId(rootPath)`.

## URL semantics

| Form | Target | Notes |
|------|--------|-------|
| `lane/<uuid>` | `lane` | UUID v4. |
| `session/<id>` | `session` | Work session; `event` anchors a chat message by sequence, `offset` positions terminal replay. |
| `file/<path>` | `file` | Opens Files at the path (in the lane worktree with `lane`), reveals `line`; traversal refused. |
| `commit/<sha>` | `commit` | The owning lane's detail; foreign fallback is the GitHub commit. |
| `artifact/<id>` | `artifact` | Local proof artifact. |
| `repo/<owner>/<repo>/branch/<branch>` | `branch` | The lane that owns the branch, else a create/import modal. |
| `pr/<owner>/<repo>/<n>` | `pr` | The PRs tab, or create-lane-from-branch. |
| `linear-issue/<KEY>` | `linear-issue` | The Linear pane focused on the issue. |
| `automation-run/<rule>/<run>` | `automation-run` | `/automations?rule=&run=`; phones and the web open the run's chat. Takes ownership. |
| `settings/<id>` | `settings` | One card (`appearance.theme`) or a whole page (`appearance`), by its id in `shared/settingsManifest.ts` (`resolveSettingsLink`). `machine` picks a Computer page; `settings/projects?project=<ap_…>` opens one project. An id this build does not have, or a page this window cannot show, opens Settings with a short message. A computer that is gone, or not the one DAEX Web shows, gets a message too. An iPhone app older than whole-page links opens Settings without a message. |
| `lane-share/<grant-id>` | `lane-share` | Invite to a shared lane (`ls_` + 32 hex); routes to `/shared?grant=<id>` ([lane sharing](../lanes/lane-sharing.md)). |
| `bot/<scout-id>` | `bot` | Opens the Scout's page (`?type=bot&id=<id>`). Every link a Scout texts to its owner. |
| `call/bot/<scout-id>` | `call` | Opens the Scout and starts a live DAEX Voice call (`?type=call&bot=<id>`). |
| `call/session/<id>` | `call` | Opens the chat and starts a live DAEX Voice call (`?type=call&session=<id>`); takes ownership like `session`. |
| `open/<place>` | `open` | A page from `shared/openPlaces.ts`; chip click only, refused by the protocol handler. |

**A call link dials at once**, from another app, a web page, the `/open` page or
inside DAEX. Two limits hold. If a call is already live, DAEX asks before it
switches to the new one. And a call link never dials late, as below.

**A call link never calls later.** `call=1` in a route is one-shot: remembered
project routes (`serializeStoredProjectRoute`) and the Scouts tab's memory drop
it, and the wait for a slow list counts from when the link opened. A Scout's
page holds the call up to 60 s while its computer connects, and says so. On the
web a call link that waited over 60 s (a sign-in, picking a project) opens the
chat without calling. A chat that opens from its saved copy starts no call and
says why (`components/app/callLinkNotice.ts`).

## Ownership

Chat, lane and PR links carry `accountMachineKey` and `projectId` together
(a session link may carry the key alone, below).

- **Stamped by** Activity items, DAEX MCP results, `daex chat inbox`, `daex link`
  (brain action `get_link_ownership`, only when the current project holds the
  item), the Work and lane menus' Copy link / Open in web
  (`remoteRuntime.linkOwnership`), the Linear agent's cards, the chat
  service's notice links (subagent waiting/blocked, Codex plan handoff:
  `getLinkOwnership`, wired from `localLinkOwnership` in the brain and desktop
  main), chat search results, and the issue dialog's chat footer
  (`localLinkOwnership` / `linkOwnershipFor`).
- **Desktop**: owned targets go through `ownerAwareNavigation.ts`; a link that
  names its place (the pair, an `accountProjectId`, or a session's lone
  `accountMachineKey`) clicked inside DAEX, whether as a chip, a markdown link,
  a terminal link or on the Scouts tab, uses `IPC.appOpenOwnedDeeplink`, never
  the browser. A gone item says "no longer in this project". An unreadable DAEX
  link says so in a toast, clicked inside DAEX or opened from outside. One that
  starts DAEX is told in the first window; with no window open, one opens.
- **A window opened for a link** waits briefly for its project binding and its
  connection list, and its own first binding and start-route redirect
  (`/` → `/work`) don't cancel the open.
- **A session link with only `accountMachineKey`** (older notices): main asks
  that computer which project holds the chat (`chats.locate`, via
  `ipcBridge.locateChatOnMachine`) and opens it as if the link named the pair.
  When the computer says it has no such chat, the box says "<computer> doesn't
  have this chat"; when it can't be asked, the box says "This chat is on
  <computer>" with "Open on <computer>" (online) or "Try again" (offline).
  The web client can't ask a computer, so it keeps its own search for these
  links and its box only says to open DAEX on that computer.
- **Web and iPhone** connect the machine, open the project, then the item
  (`webclient/shell/ownedLinkResolution.ts`; iOS waits up to 10 minutes for the
  account and offers to wake a sleeping Mac, see
  [iOS companion](../sync-and-multi-device/ios-companion.md#waking-a-sleeping-mac)).
- **A chat outside any project** (a personal or scout chat): its session link
  carries `accountMachineKey` alone, never beside a pair. `parseDeeplink`
  accepts the lone key only on session links (lane and PR links still refuse a
  half pair); desktop opens the chat on that computer as it would the pair's
  machine, the `/open` page keeps it (and `accountProjectId`), and the phone
  has always read it so (Activity and push links).
- **`daex link session`** asks the account where the chat lives
  (`linkOwnershipForMatches`): one place in a project → that computer and
  project (plus its account project); one place outside a project → the
  computer alone; copies of one account project on several computers → that
  `accountProjectId` alone, and the app picks the copy; anything else → no
  ownership, so the link opens where it is clicked. The same place answered
  twice counts once.
- An owner inferred from local snapshots is used only for links from outside the
  app, never a cold-launch restore.

## The `/open` page

`OpenPage.tsx` (at `https://ade-app.dev/open`) offers **Open in the DAEX app**
(`daex://`), **Open in your browser** (`https://app.ade-app.dev/open`, the web
client's own origin), **Install DAEX**, and on iPhone/iPad **Open in DAEX Beta**.
**Remember my choice** stores `ade.openLinksIn` (`app` | `web`); a remembered
choice opens after 1.5 s with Change and Open now. A call link does so only on
the visit that opened it: after a reload, Back or a restored tab the page shows
the choices (a mark in `history.state`). While choices show, the page
frames the web client's `/link-status` for up to 4 s (only an
`ade-link-status` message from that origin counts) and orders the choices by
whether the account has a computer online. `apps/web/api/open.ts` rewrites title
and OG tags for unfurlers in the empty `/spa.html` shell read from the Worker’s
Static Assets binding. Shared links keep the `https://ade-app.dev/open` origin
and the default DAEX preview image.

## Portable envelopes and the resolution ladder

`AppNavigationBridge.dispatchTarget` resolves strictly:

1. **Local** — the id resolves in the active project: open it, anchors included.
2. **Another connected machine** — the cross-machine union holds it for the same
   repo (`otherMachineNavigation.ts`): open it there, no card. It waits up to 3 s
   for the union. An explicit `machineId` beats a local lane with the same id.
3. **Another known project** — the envelope repo matches another project
   (`project.findForRepo`): a card that opens that project and goes on there.
4. **An account project with no copy in reach** — the account's project list has
   the envelope repo, at its address now or at one from before a rename
   (`renderer/lib/accountProjectForRepo.ts`; joined by GitHub's repository id,
   so a fork never matches). Its DAEX Cloud tab opens, and the link goes on
   there with what the account keeps. A chat with a saved copy opens on that
   tab too, not in the project in front.
5. **Foreign** — a card that says what was checked (`InboundLinkMiss`: not in the
   open project, not on the account, signed out, or the account's projects
   could not be read), the step that helps (Add project with the repository
   filled in, Sign in, Try again), and what the envelope carries (create a lane
   from the branch, open the PR or commit on GitHub, open the Linear issue).
   The lane from a branch is offered only when the open project is the link's
   repository.

A branch link takes steps 3 to 5 too, so its lane is never made in another
repository that happens to be in front.

All cards are `InboundDeeplinkModal`. Envelope parsing is lenient.

A newer navigation ends a link that still waits. A tab switch that the link made
itself does not, nor does the route that this switch brings back
(`isTabSwitchRestore` in `useProjectRouteOwnership.ts`).

**Session anchors** (`event`, `offset`) cross IPC and are handed one-shot to the
content surface through `pendingSessionAnchors.ts` (chat scroll and highlight,
terminal byte-fraction scroll). Search emits chat anchors as the persisted
`envelope.sequence`.

## Outbound: CLI and PR footer

- `daex open <url>` uses the OS opener (`open`, `xdg-open`, `rundll32.exe
  url.dll,FileProtocolHandler` with the URL as one argument) for a validated
  `daex://` or `https://ade-app.dev/open` URL. `--linear-issue <id> --branch <b>`
  is what Linear's "Open issue in coding tool" passes.
- `daex link …` builds a link and copies it: HTTPS by default, `--ade` for
  `daex://` (the flag keeps its old name), `--web` for the web client form;
  `daex link <url>` re-emits a parsed URL.
- `daex linear install` writes `~/.linear/coding-tools.json` (with a backup).
- `prService.ts` calls `ensureAdeDeeplinkFooter` on PR create, link, and shell
  body repair (branch link first, PR link after the number is known) when
  `github.prDeeplinkFooter` is enabled (default `true`, configurable across the
  account or per computer in Settings › Lanes & pull requests, and overridable
  per PR via the PR create UI or `daex prs create --no-daex-link` / `--daex-link`).
  The per-PR choice is stored on the PR row, so a later chat
  `gh pr edit --body` (shell body repair) or link cannot undo it.
  `daex prs create` returns `githubUrl` and `adeUrl`; agents put both in their
  handoff.
- `ClipboardDeeplinkBanner.tsx` shows a compact floating pill (auto-dismissing
  after 10 seconds) when a DAEX deeplink copied outside DAEX is on the
  clipboard on window focus. Links copied inside DAEX are suppressed via
  `clipboardDeeplinkSuppression.ts` plus `copy`/`blur` listeners.

## Device sign-in links

`https://ade-app.dev/device?user_code=ABCD-EFGH` (also `daex://device?...`) is the
QR code `daex connect` and the desktop sign-in card show. On iOS it opens
`DeviceSignInApprovalSheet` (computer name from `GET /device/approve`; Approve
runs the directory's one-time Clerk sign-in in an ephemeral web sheet). In a
browser, `apps/web/api/device.ts` redirects to the directory's `/device` page.

## Channel handling

Both schemes are declared in `build.protocols` (macOS `CFBundleURLTypes`);
Windows writes `HKCU\Software\Classes\daex` and `\ade` at runtime (the app is
still `ADE.exe`). Only the packaged **Stable** channel claims the OS default
(`claimAsDefault`, gated in `main.ts`); Alpha and source builds keep the
listeners but never call `app.setAsDefaultProtocolClient`. Desktop betas are the
same `com.ade.desktop` app as Stable. On Linux the claim names a desktop entry
(`native/appImageDesktopEntry.ts` writes one for an AppImage). A launch that
loses the single-instance lock exits before the boot, having handed its URL to
the running copy.

## Cross-links

- [Pull requests](../pull-requests/README.md)
- [Sync and multi-device](../sync-and-multi-device/README.md)
- [System overview](../../ARCHITECTURE.md)
