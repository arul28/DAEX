# Linear Integration

DAEX connects a Linear workspace to a project: browse and edit issues, start
lanes and agents from them, link them to branches, commits and PRs, and run the
DAEX agent in Linear. The connection follows the project to every computer on
the account; with no computer on, the account server reads Linear. The CTO uses
Linear through its tools; automations react to Linear events. The CLI is `daex`
(`ade` still works). Identifiers keep `ade` names (`ADE_LINEAR_*`,
`ade-cloud-directory`).

## Source file map

Connection and client (`apps/desktop/src/main/services/cto/`, shared plumbing
the CTO does not own):

- `linearAppClient.ts` — `ADE_LINEAR_APP_CLIENT_ID` (DAEX's public PKCE client),
  `LinearOAuthClientSource`.
- `linearCredentialService.ts` — the project's encrypted connection,
  `ensureFreshToken()`.
- `linearAccountSync.ts`, `../account/owedRemoval.ts`, `linearHomeFile.ts`, `../account/rotatingCredentialOwner.ts`
  (`decideRotatingRenewal`) — the vault item and "one owner renews".
- `linearOAuthService.ts` (loopback on port 19836 for the desktop app, worker
  bounce for the phone and DAEX Web), `linearOAuthRefreshLock.ts`,
  `linearTokenRefresh.ts`.
- `shared/linearWebSignIn.ts`, `renderer/webclient/adapter/linearSignIn.ts`,
  `renderer/webclient/linearReturn/` — DAEX Web's browser sign-in.
- `../remoteRuntime/remoteSignIns.ts` — the desktop app's browser sign-in for a
  project on another computer.
- `../integrations/accountProjectConnections.ts` — Linear, the Linear agent, the
  links on GitHub and Jira with no computer that has the project on.
- `linearTokenRefresher.ts` — when to renew, and what a refusal means;
  `linearUnsavedChange.ts` — the change that the store refused, which stays in
  use and is saved again later. The desktop and the brain use both over their
  own store.
- `linearClient.ts`, `linearClientShared.ts`, `linearQuickView.ts`,
  `linearIssueSearch.ts`, `linearInbox.ts`, `linearIssueTracker.ts`,
  `issueTracker.ts`, `linearGraphQLInput.ts` — the GraphQL client.
- `linearViewData.ts` — the list's display settings (Linear's view
  preferences), the rail data and a document's content.
- `linearLaneCardService.ts` (Open in DAEX attachments),
  `linearLiveStatusService.ts`, `linearAgentService.ts`, `linearAgentRuntime.ts`,
  `linearAgentRelayClient.ts`, `linearInboxAttentionService.ts`,
  `linearLaneSync.ts`, `linearProofPoster.ts`.
- Headless brain: `apps/ade-cli/src/services/linear/headlessLinearCredentialService.ts`,
  `apps/ade-cli/src/headlessLinearServices.ts`.
- `apps/desktop/src/main/services/automations/linearIngressService.ts` — Linear
  webhook ingress for automations (`linear_ingress_events`).

Account server and relay: `apps/account-directory/src/cloud/integrations.ts`
(`POST /cloud/integrations/linear/query`), `linearRenewal.ts`
(`cloud_linear_renewals`, migration `0041`), `apps/push-relay/src/accountVault.ts`;
client `apps/desktop/src/shared/adeCloud/integrationReads.ts`,
`shared/linearIssueNormalize.ts` (also the closed state types, the list's
state-type order and the PR URL check), `shared/linearDisplayPreferences.ts`
(the default display and how patches merge; one copy for every surface); iOS `Services/SyncService+LinearAccount.swift`.

Renderer and iOS: `renderer/components/app/LinearQuickViewButton.tsx`,
`LinearIssueBrowser.tsx` (+ model, rows, detail pane, property pickers),
`renderer/components/app/linear/` (the list's model, display settings, rail,
toolbar, virtual rows, document reader, PR chips and the DAEX status column
`adeStatus.tsx`/`adeStatusIndex.ts`), `LinearPaneHeader.tsx`,
`LinearPaneModal.tsx`, `LinearIssueSelectModal.tsx`,
`IssueLaunchHost.tsx`; `renderer/lib/linearBatchLaunch.ts`,
`launchedLanesHighlight.ts`; `settings/LinearSection.tsx`,
`settings/integrations/linearSignIn.ts` (`useLinearSignIn`);
`lanes/LinearIssueBadge.tsx`; iOS `apps/ios/ADE/Views/Linear/`
(`LinearPaneSheet`, list, `LinearIssueGrouping`, `LinearIssueListMenus`,
detail, launch, `LinearConnectionScreen`,
`LinearOAuthRunner`).

Shared and CLI: `shared/linearMagicWords.ts` (`Refs`/`Fixes`),
`shared/linearIssueBranch.ts`, `shared/chatContextAttachments.ts`;
`apps/ade-cli/src/cli.ts` (`buildLinearPlan`), `issueCliFields.ts`.

## Gotchas

- **Desktop OAuth needs port 19836** on the computer whose browser opens, and on
  the project's computer; the loopback flow does not pick another. For a project
  on another computer, the desktop app listens on this computer and forwards the
  [one callback](../remote-runtime/README.md#provider-sign-ins-on-another-machine).
  The verifier and the token stay on the project's computer. DAEX
  Web has no listener and uses the worker bounce
  ([Connecting from DAEX Web](#connecting-from-daex-web)).
- **End a sign-in with `cto.cancelLinearOAuth`**, for the person's own sign-in
  and for an agent install. Cancel, timeout and error all call it, so a late
  approval saves nothing. A token that is already being saved is not cancelled.
- **Never exchange a refresh token outside the owner rule.**
- **`clientId` is written only when proven** (a sign-in or refresh with that
  client succeeded); never fill it from the configured client.
- **The server keeps people on `linear_renewing`** for up to the 10-minute grace
  while a computer still owns an expired grant.
- **Writes need a computer; reads may not.** With no computer answering, panes
  read through the fixed `CLOUD_LINEAR_OPS`; every write goes to a machine that
  holds the project, by its pin. A new write must not fall back to the account
  route. The connection itself is the one exception
  ([Connect and disconnect](#connect-and-disconnect)).
- **CRR strips non-PK uniqueness**: no `ON CONFLICT(<unique column>)` on Linear
  tables.

## The connection

Each project has its own connection:

1. **OAuth** ("Sign in with Linear"): the DAEX Linear app (PKCE, no secret, scopes
   `read,write,admin` so Linear sets up the workspace webhook), or a custom client
   (`linear.oauthClient.v1`, `read,write`). Access tokens last about 24 h; each
   refresh rotates the refresh token.
2. **Personal API key**: checked with a `viewer` query; never expires.

### It follows the project

`linearAccountSync.ts` stores the connection in the account vault (scope
`repo:<host>/<owner>/<repo>`, kind `integration`, key `linear`, value `{v: 1,
authMode, token, refreshToken, expiresAt, clientId?}`); every computer that opens
the project adopts it, DAEX Cloud included. A project with no remote keeps it on
that computer. Environment tokens (`LINEAR_API_KEY`, …) are never published.

The newest change wins, a disconnect included (`../account/sharedConnection.ts`,
which Jira uses too). A connection made here is compared by the account's own
time once a sync saw it there. DAEX runs that sync right after a sign-in and a
disconnect, because this computer's clock can be hours wrong. A connection made
for one DAEX account keeps working on that computer when another account signs in,
and never goes to that other account.

### One owner renews

A refresh token works once, so the vault item's `refreshOwner` names the one
machine that renews: the owner renews early and publishes; others only read; a
token expired over 10 minutes with nothing new lets another computer claim the
item, wait 30 s, then renew. On one machine the app and the brain share a device
id and a file lock. `invalid_grant` clears the connection; other failures keep
it. Only the computer that made the connection then also removes it from the
account: a refused copy can be an old turn, so it goes from this computer alone,
and the same turn is not adopted again.

A connection that the account shares never renews while nobody can say who owns
it: the DAEX session expired, or the vault does not answer or has an item that
this computer can't read. It waits for the next sign-in to DAEX. When the vault's
list has no item, a connection made here first asks for a sync: only after a
`ready` answer that still shows none does it renew, and the account then gets the
new turn. That is a copy from the account (credential provenance `account`), and
also a connection made here from the moment the account took it (provenance entry
`linear.sharedWith.v1`, an account id only). A connection that no account has
renews on its own; so does one made here after a DAEX sign-out, or after the
account gave it up, or with another account.

### A disconnect stays done

`linearAccountSync.disconnect` ends the connection here and removes it from the
account at every proved address of the repository. Until a sync saw that the
account has all of it (a DAEX sign-out deletes a removal that only waits for its
upload), `account/owedRemoval.ts` keeps one `linear-owed-removal.<hash>.json` for each
account (account id, addresses, time; never a token) in the project's folder in
DAEX's own home, so it survives a restart while the project's drive is away. Each
later try names the revision that it saw, and gives up when an item is newer than
the disconnect. Nobody renews the connection meanwhile, because a new turn would
look like a new sign-in. A sign-in to Linear made here before the account took the
removal replaces the old connection. `linear-sign-in.<desktop|brain>.json`
(account id and time) keeps it waiting over a restart until every address took it.
`linear-done-removal.json` (account id only) says that the removal in the account is
this computer's own, until the account has a connection again: the relay gives that
removal its own time, which can be later than the sign-in after it. `linear-disconnect.<desktop|brain>.json` (time only) records a disconnect that
the store itself did not take, so the connection ends when the drive is back,
also when it was made on this computer. When another process completes that
disconnect, the record is gone, and what the store has then stays. A renewed turn replaces only the turn
before it (`writeRenewed`), so a sign-in or a disconnect that came during the
exchange stays. While the account can't be read, the removal waits for that same
account; after a DAEX sign-out, a disconnect stays on this computer.

A DAEX sign-out ends a renewal that is still running when the connection, or its
refresh token, came from the account, also while the project's drive is away. The
renewal of a connection made here goes on, because Linear has already spent its
old refresh token.

### Connecting and managing from mobile

The phone works through its paired computer with the optional
`cto.startLinearMobileOAuth`, `cto.completeLinearMobileOAuth`,
`cto.setLinearToken` and `cto.clearLinearToken`. Only the person's own phone or
browser may save a key or disconnect (`controllerAllowed`), never another desktop
or a lane-share guest. Worker-bounce OAuth: the computer makes the PKCE session with the
webhook relay's `/linear/oauth/callback` as redirect; the phone opens it in an
`ASWebAuthenticationSession`, the relay forwards the code to
`daex://linear-oauth`, and the computer exchanges and stores it. Verifier and
token never leave the computer.

- A sign-in from a chat's connect card (`WorkLinearConnectCard`) runs on that
  chat's computer and connects that chat's project, not the open one.
- With no computer online for the project, the phone shows the status from the
  account and says that a change needs a computer
  (`computerCanChangeConnections`): it has no write path to a project's
  connection in the account vault. The phone's Jira page follows the same rule.
- Both pages are about one project (`stays(with:)`). They close when another
  project opens, for example from a link. When another computer answers for the
  same project, they stay if the account keeps the connection, and close if
  only the first computer keeps it.
- A sign-in or a key from the Linear pane, which stays open, is refused when
  another project is open by then (`LinearOAuthTarget`, `isSameProject`).
- When nobody answers (`checkFailed`), the Linear page says so with **Retry**,
  and does not offer to connect.
- **Disconnect** asks first and names its reach (`credentialStorage`). With no
  computer online, or an older one, it is greyed with the reason. It is never
  queued. The screen shows the status that the computer answers: a Linear key in
  the computer's environment still connects, and the screen says so.

### Connecting from DAEX Web

"Sign in with Linear" in Settings and in a chat's connect card, while a computer
with the project is online. It is the phone's worker bounce, with the same
redirect address on file with Linear:

1. The click opens an empty tab, then `cto.startLinearWebOAuth({ returnOrigin })`
   makes the PKCE session on that computer. The computer puts a mark in front of
   the `state` (`web-ade.<uuid>`, `web-daex.<uuid>`), only for an address that
   `shared/linearWebSignIn.ts` lists.
2. The relay reads the mark and redirects to that listed page, `/linear-return`,
   with the code in the `#` part, which no server gets. A state without a listed
   mark goes to the phone app as before. The relay never takes an address from the
   request.
3. The page removes the code from the address bar, then offers the answer to this
   browser's DAEX Web tabs over a `BroadcastChannel`, once a second until one takes
   it. Only the tab that holds the same `state` takes it, so another person's
   approval link connects nothing.
4. That tab sends `cto.completeLinearMobileOAuth` to the computer. The computer
   checks its own session and `state`, exchanges the code once and saves the token.
   A repeated completion with the same `state` gives the same answer, so a client
   that lost the answer can ask again.

- Cancel, a refusal in Linear and a blocked pop-up each say so. A tab closed
  before Linear's page opens says so too. After that, Linear's page can hide its
  tab from DAEX, so a closed tab waits until Cancel or the 5-minute limit. A
  reload of the DAEX tab ends the sign-in: the return page then says to start
  again.
- A computer with an older DAEX has no `cto.startLinearWebOAuth`, or keeps
  `cto.setLinearToken` for itself: that choice is dimmed and says to update it.
- Disconnect sends `cto.clearLinearToken` to the same computer and answers with
  the status as it is then (a token from the environment still connects). It ends
  the sign-ins that wait: this browser drops its own, and the computer refuses each
  one that started before the disconnect (`getDisconnects()`), from any window,
  phone or browser. A sign-in that waits on another computer is not ended.
- The API key goes to the same computer (`cto.setLinearToken`). It saves the key,
  then answers with Linear's word on it; the browser keeps no copy. A key that
  Linear refuses stays saved, as in the desktop app, until a new one or a
  sign-in replaces it.
- Adding the agent to a workspace has no worker bounce, so it needs the desktop app.
- Another origin than the two listed ones (a local build) gets no browser sign-in.

## With no computer

```text
POST /cloud/integrations/linear/query   { origin, op, vars? }
```

- The server reads the project's vault item with the caller's bearer; the token
  stays in that request's memory.
- `op` is one of `CLOUD_LINEAR_OPS`: `identity`, `teams`, `projects`, `issues`,
  `searchIssues`, `issue`, `issuesByIds` (≤50), `comments`, `customViews`,
  `notifications`. It never runs a caller's query; a filter is ≤8,000 characters.
- The answer is Linear's `data`, normalized by the client
  (`linearIssueNormalize.ts`, or Swift on iOS).
- Linear and Jira together: 30 requests a minute per account. Reads only; an older
  server's 404 keeps the old behavior.

| Code | Status | When |
|---|---|---|
| `linear_not_connected` | 409 | No connection. |
| `linear_renewing` | 409 | The server is renewing. |
| `linear_needs_renewal` | 409 | Expired and only a computer can renew. |
| `rate_limited` | 429 | Over 30 a minute. |
| `integration_failed` | 502 | Linear failed or timed out (15 s). |

### Connect and disconnect

The connection is a vault item, so the desktop app changes it with no copy of the
project (`accountProjectConnections.ts`). For a DAEX Cloud pin, the preload sends
the calls listed in `shared/adeCloud/projectConnections.ts` to main
(`ade.adeCloud.projectConnection`), not to a computer: the Linear and Jira
connection, the Linear agent (add, remove, rules), the repository's links on
GitHub, the list of Jira projects, and the project settings that the account
keeps ([Project pages](../onboarding-and-settings/README.md#project-pages-with-no-copy-online)).

- Only the app's own window has it. It is no runtime action, so no agent and no CLI
  reaches it, and no answer has a token.
- The project must be on the signed-in account's list, on GitHub or hosted by DAEX.
  Each write names the account, and goes to every proved address of the repository.
- The browser is on this computer, so the app takes Linear's callback itself. The
  grant names the DAEX app and has no `refreshOwner`: the server, or the first
  computer that needs it, claims it.
- A change is complete after the upload. An older copy at an address this computer
  did not prove stays, and the disconnect then says so.
- The agent install is an OAuth of the workspace. Its token goes to the DAEX
  server, not to a computer, so this computer's browser and callback are enough.
  The model that works the issues is a choice of a computer with a copy.
- The links use this computer's GitHub sign-in and name the repository by the
  account's address; GitHub shows and adds them only for an admin.
- DAEX Web has no vault: with no computer online it shows the status, dims the
  changes and names the project's computers.
- With no copy online, the Linear and Jira settings pages use this pin
  (`useAccountProjectPage`).

### The settings page

- The page belongs to the project (`useOpenProjectKey`), not to a copy: a copy
  that comes online or goes offline, another picked copy, or leaving the page does
  not stop a sign-in that waits. The store in `linearSignIn.ts` holds it, with the
  pin it started on.
- The line at the top and the Disconnect dialog say how far the connection
  reaches (`integrations/connectionReach.tsx`): all computers and DAEX Cloud, or
  one computer (no Git remote, signed out, or an account that can't take it).
- A change reads the status again, also after an error. A typed key stays after a
  refusal and goes after a success.

### The server renews a DAEX-app grant

When the token ran out and the grant's `clientId` is the DAEX app, the server
renews under the same owner rule (`linearRenewal.ts`, owner `ade-cloud-directory`):
claim with a vault CAS after the owner's 10-minute grace (answering
`linear_renewing`), let the claim stand 30 s, lock the row and check the vault is
unchanged, exchange after the response (`waitUntil`), seal and publish with a CAS
(a failed publish is retried by the minute cron through the push relay's lease
route). Custom-client grants, grants with no `clientId` and API keys are never
renewed. `invalid_grant` drops the row; three other failures drop it.
`CLOUD_LINEAR_RENEWAL=0` turns renewal off.

## Read surface

`linearClient.ts` serves desktop and the headless brain: issue reads, projects,
paged search (`searchIssues(term:)`; identifier-shaped queries match number and
team key first; title/description fallback), counts (`countIssues`: 250 ids per
request, cached 60 s and dropped after any issue create, update, archive or
delete through the client, skipped under 20% hourly budget so the pane shows `+`),
custom views, the quick view (parallel queries), comments, labels, users, inbox.
Writes: `updateIssue` (one `issueUpdate`), comments, labels, webhooks. Blockers
come from "blocked by" relations. The desktop pane is `LinearIssueBrowser`; one
issue opens per [Issues](../issues/README.md). iOS routes
`daex://linear-issue/<IDENT>` to its pane. `@linear/sdk` supplies types only;
DAEX sends its own GraphQL (the SDK's webhook helper rejects deliveries older
than 60 s).

## The issue list

Shaped like Linear's own. Tabs: Active (Todo and In Progress), Backlog, All,
plus the rail's teams, projects, cycles, labels, initiatives, views and
documents (`getLinearRailData`, `getLinearDocument`; an older brain shows
"needs a newer DAEX").

- **Display menu**: grouping (status, assignee, project, priority, label,
  cycle, milestone, team or none), nesting (sub-issues under their parent in
  the same group; a parent in another group is a muted context row), ordering
  and row fields. A group's "+" opens a fresh create form prefilled for that
  group; it never touches the saved draft.
- **Settings come from Linear.** `getLinearViewPreferences` reads the tab's or
  view's preferences; `updateLinearViewPreferences` writes a patch and keeps
  keys DAEX does not edit. When Linear refuses (a team-scoped tab), the brain
  keeps the project's settings itself (source `"ade"`, "Saved in DAEX only").
  The renderer re-reads after 60 s and on window focus and keeps unsaved or
  refused changes as a patch over each read.
- **Hidden groups** use Linear's ids for the grouping (priority `"0"`–`"4"`;
  "No X" groups use keys such as `assignee:none`), the same on desktop and
  iPhone.
- **First paint.** A pointer that rests on the Linear button reads the first
  page (`prefetchLinearPane`; never for DAEX Cloud). A list not read before shows
  the matching issues other lists hold until Linear answers; meanwhile its
  counts wait (no total from another list, no partial count as exact). A
  created issue joins the open list (one Linear alone can match reads again),
  a read answered from before it still shows it, and other lists read again
  when they next show.
- **Completed issues** are off by default and left out on the server (query
  and counts); the list pages until it fills.
- **DAEX status column**: each issue's lanes, chats and PRs on any machine. A
  bare lane id from an attachment counts only when it is unique across
  machines; Linear's PR attachments join DAEX's PR rows.
- **iPhone** groups, nests and has the same display menu
  (`LinearIssueGrouping.swift`, `LinearIssueListMenus.swift`).

## Lanes, commits and PRs

- **Lane from an issue**: name `IDENT title`, branch Linear's `branchName` (what
  Linear's GitHub integration matches), else `ident-title-slug`.
- **Storage**: `lane_linear_issues` (primary), `lane_linear_issue_links` (more).
- **Commits**: `gitOperationsService.commit` adds `Refs IDENT:` when the subject
  does not name the issue.
- **PR body**: `ensureLinearPrReference` adds `Fixes IDENT` or `Refs IDENT`
  (`closeLinearIssueOnMerge`); `prService.applyLinearPrLinkage` writes one "Linked
  Linear issues" block (`<!-- ade:linear-links v=N -->`).
- **Chat context**: a chat on a lane with an issue gets a `linear_issue`
  attachment.

## Session-scoped issue attachment and CLI context injection

A session can carry issues without a lane (`session_linear_issues`, through
`window.ade.lane.*`: `attachLinearIssueToSession`, `detachLinearIssueFromSession`,
`listLinearIssuesForSession`, `listLinearIssuesForLaneSessions`,
`unlinkLinearIssues`). With a lane, the issue also goes to
`lane_linear_issue_links` (source `chat_attach`), never replacing the primary. At
agent start the issues go to a context file and the agent gets
`ADE_LINEAR_ISSUE_IDS` and `ADE_LINEAR_CONTEXT_FILE` (no Linear credentials
needed). When `ADE_LINEAR_ISSUE_IDS` is missing, a `daex linear` write that needs
the session's issue reads `listLinearIssuesForSession` once: one attached issue
is used, several are refused with their ids. On PR open, session issues link to
the PR.

## Batch launch

Several issues open `IssueLaunchHost` (see
[Issues](../issues/README.md#starting-work-from-an-issue)); `findIssueConflicts`
checks each lane's primary issue and links. New lanes highlight for 30 s in Lanes
(`launchedLanesHighlight.ts`). On iPhone, "Launch agent" deletes the new lane if
the agent fails to start.

## Live status

`linearLiveStatusService.ts`, off unless `ADE_LINEAR_LIVE_STATUS_ROUNDTRIP=1`:
agent start moves the issue to In Progress, assigns it and comments the branch;
PR open comments the PR link; merge moves linked issues to Done. Best effort,
never blocking.

## The DAEX agent and Linear events

- **The DAEX agent** (`linearAgentService.ts`): the webhook relay sends each
  `AgentSessionEvent` to the delegating account; a machine with a matching
  `linear.agent_*` automation claims it (first claim wins) and runs the rule;
  activities go back to Linear through the relay, which holds the app token.
- **Inbox "needs you"** (`linearInboxAttentionService.ts`) on the chat of a lane
  carrying the issue (newer than the watermark only).
- **Lane sync** (`linearLaneSync.ts`) from `Issue` webhooks.
- **Proof** (`linearProofPoster.ts`): a lane's screenshots and recordings post to
  its issues once when it opens a PR.
- **Event wakes**: a Linear delivery wakes a resting DAEX Cloud computer that
  listens to its organization or agent session.

## `daex linear`

Uses the brain's connection (no key needed): `attach`, `detach`, `issues`,
`attached`, `my-issues`; `create --team <KEY> --title "…"` with every form field
(`--description[-file]`, `--state`, `--assignee`, `--priority`, `--label`,
`--project`, `--milestone`, `--cycle`, `--estimate`, `--due`, `--parent`,
`--template`; links to the session's issue unless `--standalone`; near-duplicates
refused without `--allow-duplicate`); `edit <id>`; single-field `set-*`, `assign`,
`label`, `unlabel` (`none` clears); `relate <id> --blocks|--blocked-by|--related|--duplicate-of`.
Lifecycle verbs run with no confirmation and print the command that undoes
them: `archive`, `restore` (archive or trash), `delete` (Linear's trash, kept
30 days; never a permanent delete), `cancel`, `reopen`, `duplicate <id> --of
<id>`, `comment-edit`, `comment-delete` (its text stays in the output). The CTO
has the same verbs as tools (`archiveLinearIssue` … `deleteLinearComment`).
`issue --images` and `issue-comments --images` download the Linear-hosted
pictures (`linearImages.ts`: `uploads.linear.app` only, https, PNG/JPEG/WebP/GIF
checked by bytes, 10 per call, 10 MB each, the credential dropped on any
redirect off that host) into `.ade/cache/linear/<issue>/` on the machine that
runs the command; the CTO's `getLinearIssue` takes `images: true`.
`issueCliFields.ts` resolves names; `--assignee me` is the connected user; an
ambiguous name is an error listing matches.

GitHub-synced issues: Linear mirrors comments to a synced GitHub issue (often a
public repo). `issue` shows `github sync` (Linear `syncedWith`), and the
`linear_issue_tracker` action's `createComment` / `updateComment`, `issues.comment`
on a Linear issue (`daex issue comment`), and the CTO's `commentOnLinearIssue` /
`editLinearComment` refuse on such an issue unless the caller passes
`allowPublic: true` (`--allow-public`; `linearGithubSyncGuard.ts`). The desktop
issue view passes it: the person writes there knowingly. DAEX's own automated
status comments call the client directly and are not gated, and raw
`linear graphql` is an escape hatch the guard does not parse.

## Deeplinks and attachments

`linearLaneCardService.ts` builds "Open in DAEX" attachments: portable links use
`https://ade-app.dev/open`; machine-local chat and lane links use
`daex://session/<id>?lane=<lane-id>` (old `ade://` links still open).

## Database tables

In `.ade/ade.db` (CRR): `lane_linear_issues` (by `(project_id, lane_id)`),
`lane_linear_issue_links` (`role`, `source`, `include_in_pr`, `close_on_merge`,
`evidence`), `session_linear_issues` (delete-then-insert keeps `(project_id,
session_id, issue_id, role)` unique). `linear_ingress_events` is written by the
automations' Linear ingress (a webhook replay guard; never pruned). The
`linear_issue_claims`, `linear_workflow_*` and `linear_dispatch_*` tables stay in
the schema with no writer. The account directory keeps `cloud_linear_renewals`.

## Cross-links

[CTO](../cto/README.md), [Lanes](../lanes/README.md), [Chat](../chat/README.md),
[Automations](../automations/README.md), [Issues](../issues/README.md),
`apps/push-relay/README.md`, `apps/webhook-relay/README.md`.
