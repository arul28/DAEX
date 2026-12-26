# Lane sharing

Lane sharing gives another DAEX account (the guest) limited access to one lane
on one of the owner's machines (the host). The guest sees the lane's chats and
sessions and can comment, write drafts or run turns when allowed. The lane,
worktree, chats and provider sign-ins stay on the host. The guest never gets a
pairing, a sign-in or a credential of the owner.

| Part | Where | Holds |
|---|---|---|
| Account directory | `apps/account-directory/src/laneShares/` (Worker + D1) | The index of grants (giver, receiver, lane, machine, preset label, risk label, end date, state), invites, one-use tickets, revocation. No detailed rights; a grant never opens a machine. |
| Host | `apps/ade-cli/src/services/sync/laneShare*.ts` (brain) | Rights per grant (local only), guest gates, message counters, the move service. **The only authority** over what a guest may do. |
| Clients | `apps/desktop/src/renderer/components/laneShare/**` (desktop and web) | Owner share sheet and marks, Settings › Sharing, the guest's shelf, page and connection. |

The trust statements live in
[`apps/account-directory/README.md`](../../../apps/account-directory/README.md#lane-sharing);
this page explains how the code meets them.

## Source file map

| File | Owns |
|---|---|
| `apps/account-directory/src/laneShares/` | Directory routes, invites and email limits, tickets, sealed guest relay tokens, D1 Clerk cache, grant rows; `links.ts` share links, join requests, GitHub-bound invites and guest wakes; `guestPush.ts` privacy-safe non-blocking guest push notifications. |
| `apps/desktop/src/shared/laneShareRights.ts` | Rights type, parser, presets, risk, agent ceiling, display name. |
| `apps/desktop/src/shared/types/laneShare.ts`, `laneShareDirectory.ts`, `laneShareGuestDirectory.ts` | Contracts, directory shapes, the guest's account calls. |
| `apps/desktop/src/shared/laneShareMove.ts`, `messageAuthor.ts` | Move trust rules and payload; host-stamped message author. |
| `apps/ade-cli/src/services/sync/laneShareHostService.ts` | The `lane_share` owner actions. |
| `apps/ade-cli/src/services/sync/laneShareGrantService.ts` | Grant list and ticket redemption (fail closed). |
| `apps/ade-cli/src/services/sync/laneShareGuestHello.ts`, `laneShareGuestRouter.ts`, `laneShareGuestHost.ts`, `laneShareGuestGates.ts` | Guest hello and admission, routing to the right project, peers and per-envelope gates. |
| `apps/ade-cli/src/services/sync/laneShareGuestPolicy.ts`, `laneShareGuestCommandPrep.ts`, `laneShareGuestScrub.ts`, `laneShareGuestQueue.ts` | Default-refuse lists, locks and limits, payload scrubbing, queued-message re-checks. |
| `apps/ade-cli/src/services/sync/laneShareMoveService.ts` | Moving a chat. |
| `apps/desktop/src/main/services/lanes/laneShareRightsStore.ts` | Host rights and counters (two local-only tables). |
| `apps/desktop/src/main/services/chat/laneShareMoveChat.ts`, `laneShareMoveTransfer.ts` | Landing a moved chat; bundle bytes. |
| `apps/desktop/src/renderer/components/laneShare/`, `guest/` | Owner UI (`LaneShareHeaderButton.tsx` Share button and popover, `LaneSharePanel.tsx`, `LaneShareLinkBar.tsx`, `LaneShareAddPeople.tsx`, `LaneShareCustomPane.tsx`, `LaneShareLinkLanding.tsx`, `SharingSettingsPage.tsx`, `SharingRequestsSection.tsx`); guest connection, store, shelf, page, chat pane, welcome, ask for more, wake, move. |
| `apps/desktop/src/renderer/webclient/sync/relayReady.ts` | Relay ready handshake for browser sockets. |
| `apps/ade-cli/src/services/sync/syncRemoteCommandService.ts` | The phone's `laneShare.*` sync commands (including `receiverGithub` invites and controller-only `moveReceive*` / `movePack*`). |
| `apps/ios/ADE/Models/LaneShareModels.swift`, `LaneShareGuestModels.swift`, `Services/SyncService+LaneShare.swift`, `LaneShareGuestDirectoryClient.swift`, `LaneShareGuestConnection.swift`, `LaneShareGuestProtocol.swift`, `LaneShareGuestStore.swift`, `LaneShareGuestStore+Move.swift`, `LaneShareGuestStore+Tools.swift` | Phone: owner rights/presets/risk and machine commands; guest directory client, ephemeral P-256 DPoP WebSocket connection, live guest session store, tools, and Move Chat runner. |
| `apps/ios/ADE/Views/Lanes/LaneShareSheet.swift`, `LaneShareSheetModel.swift`, `LaneShareRows.swift`, `Views/Lanes/Guest/`, `Views/Settings/SettingsSharingPage.swift` | Phone: owner share sheet (requests, access level, invite, people, link), person screen, Settings › Sharing; native guest link pass, live guest lane screen (chats, composer, transcript, sheets, tools drawer, Move Chat). |

## Gotchas

- **The host is the only authority.** Every guest envelope and command goes through the default-refuse lists in `laneShareGuestPolicy.ts`. A new guest-reachable command needs a rule there with its scope, kept arguments and right.
- **Never trust a client's lane id.** Guest commands resolve the session's lane from the host's own database.
- **Rights can change mid-command.** The host compares the rights object right before running (no await in between), refuses a stale one, and gives back the counted message.
- **Caller class comes from the session, never arguments.** Anything not exactly `person` is an agent.
- **Both host tables are local-only** (`LOCAL_ONLY_CRR_EXCLUDED_TABLES`); never let them replicate.
- **Windows hosts cannot offer CLI typing** ([Platform notes](#platform-notes)).

## Rights

`LaneShareRights` (`laneShareRights.ts`). Anything from outside the builders
goes through `parseLaneShareRights`: unknown keys are dropped, and only an
exact `true` turns a switch on.

| Group | Switches |
|---|---|
| See | `chats`, `subagentChats`, `cliSessions`, `shells` (read only), `historyBeforeShare` |
| Speak | `comment`, `drafts`, `send`, `steer`, `interruptAnyTurn` |
| Run | `startChats`, `startCliSessions`, `typeInCliSessions`, locks on `models`, `reasoningLevels`, `permissionModes` |
| Decide | `approvals`, `questions` |
| Tools | One read switch per domain; only `file`, `git`, `diff`, `pr` grant reads (`LANE_SHARE_TOOL_READS`). |
| Limits | `messagesPerDay`, `messagesTotal`, `endsAt` |
| Privacy | `hideMachines`, `hideModels` |

Presets: **Watch** (see chats, subagents, CLIs, shells from the share's
start), **Comment**, **Suggest** (drafts the owner sends), **Collaborate**
(send, steer, new chats; modes locked to `default`/`plan`; 50 messages a day;
the owner still answers approvals and questions).

The UI offers three roles over these presets: **View** (Watch), **Feedback**
(Suggest) and **Collaborate** (`LANE_SHARE_ROLES`, iOS `LaneShareRole`).
Comment and hand-tuned rights show as their own pressed choice. Picking
Collaborate seeds `run.models` with the lane machine's default usable model
(`laneShareDefaultModels.ts`) so "New chat" works at once.

`laneShareRiskLevel`: **High** for CLI typing or starts, approvals, the
terminal switch, and unlocked permission modes; **Medium** for other turn
starts, interrupting others, questions, history, tool reads; **Low**
otherwise. A high-risk share needs `confirmHighRisk: true`; the host refuses
the write without it. `laneShareMayMove` (Collaborate) gates moves.

## The owner's side

The `lane_share` action domain on the lane's machine
(`laneShareHostService.ts`): `create`, `list`, `updateRights`, `revoke`,
`resendInvite`, `listReceived`, `leave`, `move*`, and the link and request
actions `links`, `createLink`, `revokeLink`, `listRequests`,
`approveRequest`, `denyRequest`, `laneSettings`, `setLaneSettings`. A person may call all of
them; an agent only `list`, a Watch `create` and `revoke`. Other actions are
user-only (`ADE_ACTION_USER_ONLY`; `mayUseUserOnlyActions` in
`adeRpcServer.ts` admits only a DAEX desktop client with no agent identity).
A guest never reaches the domain.

The renderer calls `window.ade.laneShare.*` with the lane's pin. The hosted
web client answers `lane_share_desktop_only`.

The phone (owner side only) uses sync commands on the lane's machine, which
call the same service as a person: `laneShare.list` (viewers allowed), and
`laneShare.create`, `laneShare.updateRights`, `laneShare.revoke`,
`laneShare.resendInvite`, `laneShare.links`, `laneShare.createLink`,
`laneShare.revokeLink`, `laneShare.listRequests`, `laneShare.approveRequest`,
`laneShare.denyRequest` (controller only, never queued while offline). They
are optional capabilities: a phone shows sharing only on a machine that
advertises them, and a guest never reaches them (they are not on the guest
command list). A lane on another machine sends to that machine
(`fleet|<machine>|<lane>` ids, the machine's project id), never to the
focused one.

- `create` asks the directory for an invite with the owner's token, then stores the rights locally.
- `revoke` closes the guest's connections first, removes queued messages not yet started, then tells the directory; a failed directory call leaves the share "removed here" with **Retry**.
- **Two clones on one computer:** only the clone that holds the lane enforces its grants. `updateRights`, `revoke` and `resendInvite` refuse a grant whose lane is not in this checkout (`refuseGrantOfAnotherClone`), and `list` answers only its own. With `scope: "account"` (Settings › Sharing) it answers the other clones' grants too, not marked `local`. A grant carries no checkout id, so a clone made by copying `.ade` (same lane ids) is told apart by the project name on the grant; a clone that also has the same name, or that copied the stored rights, can't be. When a lane is deleted and the directory does not record its revoke, the clone that held it remembers the share until DAEX restarts, so **Remove access** can be tried again there; after a restart Settings › Sharing ends it at the account (its guest is already disconnected). Settings › Sharing finds the clone that holds each share (`ownSharesAcrossCheckouts` in `laneShareRoutes.ts`) and sends edit, re-send and remove there. It asks open tabs, the account's copies and the folders only this computer's brain knows. A Git worktree opened as a project is asked last: it is not a copy of the repository, but it has lanes and shares of its own.
- **Links and requests:** the host polls the directory for requests to its lanes (`laneShareHostLinks.ts`: once 20 s after start, then every 15 s while the machine has a share, a live link or a request (the directory's `linkLaneIds` names the lanes with live links, so a restart keeps the pace; creating or reading a live link immediately reschedules past a long idle timer), every 10 minutes otherwise) and raises `lane_share_requests_changed` whenever requests appear or disappear. Invites and knock requests converge to one state per person per lane: inviting someone who already knocked (confirmed against live Clerk ownership under the giver's budget) activates the grant and approves their knock atomically; knocking while holding a pending invite auto-accepts the invite; revoking a grant closes duplicate open requests for that person. A new request shows a sticky toast, an accent dot on the Share button, a row on top of the Share popover (which also polls every 5 s while open), a row in Settings › Sharing, and a phone push (`ADE_LANE_SHARE_REQUEST`, `daex://lane-share-request/<id>`) with **Approve** and **Deny** (an upgrade's push names the role it gives); the phone's answer goes to the lane's computer, so it works only while that computer is online. A wake ask is the exception: its lane's computer is the one asleep, so the directory lists it to every computer of the owner, any of them approves it, and the push carries a collapse id so it shows once. The phone's Approve reaches the project open on that computer; a request for another open project's lane is answered by that project (`otherLaneShareServices`). An approve holds only while the lane is still on the computer that checked it. A lane that moves to another computer (`POST /lane-shares/:id/move`) takes its grants, links and open requests in one batch, and its unused one-time links turn off, since their access is stored on the old computer.
- **Ends when the pull request merges:** a share can end when the lane's open PR merges (`endsWhenPrMerges`); the host revokes it when it sees the merge (`lane_share.host_pr_merged_end`).
- The host pushes `lane_share_event` (`lane_share_changed`, `lane_share_presence_changed`, `lane_share_guest_turn_running`, `lane_share_move_changed`); `laneShareStore.ts` refreshes from these, so a lane with no share costs no extra call.

### Shares made by an agent

An agent can make only a read-only share, so a share made by an agent cannot
change anything on the host.

- **Who is an agent:** caller class comes from the RPC session (`run_ade_action` drops any `callerClass` argument). A person is a DAEX desktop client with no agent identity; everyone else (the CLI, an agent's shell, a DAEX MCP connection, another brain) is an agent.
- **The ceiling:** `laneShareAgentRightsRefusal` refuses, never clamps, any switch above Watch, naming each. Privacy, end date and limits may be set. An agent's share must come out low risk (`agent_watch_only`).
- **Rate:** 5 agent shares an hour per machine (`AGENT_SHARES_PER_HOUR`, in memory).
- **Privacy defaults:** an agent's share hides at least what the person's `laneShare.defaultRights` hide; unreadable defaults hide both.
- **No change of a share:** refused when the lane and email already have a live share or a create in progress.
- **Record and notice:** rows store `created_by`; surfaces show "Made by an agent". A new agent share shows the owner a sticky toast once with **Remove** and **View** (`laneShareAgentNotice.tsx`).
- **Requests and links:** an agent may list requests (`daex lanes share --requests`) and read or copy the lane's knock link (`daex lanes share --link`); approving, denying, making a one-use link or resetting the link is person-only.
- **CLI:** `daex lanes share --lane <lane>` lists; `--add <email>` makes a Watch share; `--remove <email|grant id>` stops one. `--access` takes only `watch`.
- **DAEX MCP:** full-access connections only (read-only connections cannot see or call the typed `lane_share` tool or run `lanes share` / `lane_share.*` actions). Full-access `lane_share` exposes plain-text `list`, `create_watch` (Watch-only ceiling, agent caller class), and `revoke`.
- Changing `laneShare.defaultRights` is person-only.

### Surfaces

- **Share button** (`LaneShareHeaderButton.tsx`): always in the chat header and in every lane's header, including the main checkout (`primary` lane, which shows an inline amber warning when agent work / Collaborate is enabled). Unshared it is a quiet borderless `UserPlus` icon button; shared it shows the guests' faces (a ring for who is here now) and an accent dot when requests are open.
- **Share popover** (`LaneSharePanel.tsx`): requests on top when present (Let in as a role, Give a role, Deny; a Collaborate ask says what it allows); the `View | Feedback | Collaborate` access level first (governs both invites and the link, updating a live knock link in place); add people by email or GitHub; the compact link row (`Ask to join · <role>` / `One-time · <role>`, Copy link, Copy with a note, Reset, Turn off); on a cloud lane "Allow guests to wake"; and People (only when someone has access — face, name, Here now / last seen / invite time left, role menu, ••• with Customize, Resend, Move this chat, Remove with a 6-second truncated Undo row).
- **Customize** (`LaneShareCustomPane.tsx`, `LaneShareRightsPanel.tsx`): one person's exact rights over the popover, live risk, the end date and "Or when the pull request merges".
- **Link landing** (`LaneShareLinkLanding.tsx`, `/shared?link=…`): who invited you to which lane with which role; Request access with an optional note, or Join for a one-use link; then the waiting state (hiding the empty "Shared with me" sidebar when the visitor has no other received shares). When the owner opens their own share link (`isOwner`), the directory includes `ownerLaneId` and `ownerMachineKey` (omitted for non-owners) and the page jumps straight to that lane on its owning computer.
- Lane menu: **Share lane…**, **Manage sharing…**, **Stop sharing with all**. `LaneShareMark.tsx` on the lane row.
- A guest's messages show "From <name>"; drafts name their author.
- **Phone:** **Share lane…** / **Manage sharing…** in the lane row menu and the lane page's menu; a sharing mark in a shared lane's chat header (filled while a guest is connected). The share sheet is a bottom sheet on a phone and the Duo's outer screen and a right pane (`inspector`) on the Duo's inner screen and iPad: requests first (Let in as a role, Deny), invite (address and role), people with access (monogram, Here now / last seen / invite time left, role; swipe to remove) and the link (Copy link, Share…, one-time link, Reset, Turn off). **Settings › Sharing** on the phone lists requests (every lane on every live computer, answered on the lane's computer) and the open project's shares from every live computer (one `laneShare.list` each), grouped by lane. The header mark reads the list at most once a minute per machine.
- **Settings › Sharing** (`SharingSettingsPage.tsx`): **Requests** (to every lane, routed across all open tabs, connected computers, and local copies — with multi-checkout fallback and Deny available even when a lane's computer is offline), Lanes you shared (from the directory, `GET /lane-shares/given`, so it works with no computer online), Lanes shared with you, and Default access (3-role `View | Feedback | Collaborate` control over `laneShare.defaultRights`). Rights changes go only through the lane's computer; a directory-side revoke takes effect at the host's next grant read (30 s).

### Host records

`laneShareRightsStore.ts` keeps rights and counters per grant in two local-only
tables. Calls are synchronous, so `claimMessage` is atomic: two requests cannot
both take the last message. The items table records a guest's drafts and
comments (the only ones it may edit), queued messages (removed on revoke) and
the chats it sent turns into.

## The guest connection

### Reaching the host

1. The guest asks the directory for a ticket (`POST /lane-shares/:id/connect`) with its own token and its DPoP key thumbprint (desktop in main via `accountBridge.ts`; web with the page's session).
2. It dials the host's **DAEX Relay** address only; the directory never gives out LAN or tailnet addresses. When `GUEST_RELAY_ADMISSION_SECRET` is configured on both `ade-account-directory` and `ade-tunnel-relay`, the directory returns a short-lived (2-minute TTL) sealed `/connect/g1.<token>` URL so guests never learn the raw `machineKey`, revoked guests cannot mint new tokens and are rejected at the relay edge once the token expires (with in-window tokens still refused at host ticket redemption), and guest sockets stay isolated in their own tunnel quota.
3. It sends a hello with `auth: { kind: "guest", deviceId, ticket, dpop }`. `parseHelloPayload` refuses a guest hello that also carries an account or relay token or a secret.
4. The host redeems the ticket with its owner's token (`POST /lane-shares/host/redeem`), admits only a hello signed by the ticket's DPoP key, and never writes a pairing record.
5. `hello_ok.laneShareGuest` names the user and lanes. Refusals: `lane_share_refused`, `lane_share_unavailable` (retry later), `lane_share_paused` (archived lane or no rights set).

**Any project of the machine.** The shared sync listener serves one project at
a time, so a guest landing on the wrong project is redeemed there and handed
(`releasePeerForHandoff`) to `laneShareGuestRouter.ts`, which picks the project
with the grant's repository. A non-served project serves guests from a
guests-only host (`laneShareGuestsOnly`: no listener, discovery or changesets),
stopped after two idle minutes.

While a guest is connected, the host re-reads its grant list every 30 s
(`LANE_SHARE_GRANT_REFRESH_MS`) using conditional `sinceEtag` polling; a missing grant gives no access. With no guest,
no timer runs. At most 3 devices per guest per grant.

### What the host lets through

`laneShareGuestPolicy.ts` is default refuse:

- **Inbound:** heartbeat, command, chat and terminal subscribe/history, `chat_tool_result`, `terminal_input` (a CLI session with the typing right, never a shell), `file_request` (granted lane, file switch on). Changesets, project/roster requests, resize, writes, pairing and runtime RPC are refused.
- **Commands** (`LANE_SHARE_GUEST_COMMANDS`): a fixed list of `work.*`, `chat.*`, `git.*` and `prs.getForLane`, each with scope, kept arguments and right. A spawned chat also needs `subagentChats`. `chat.getImageDataUrl` and `chat.getTurnFileDiff` have their own narrow file rules.
- **Outbound:** replies, session payloads of the granted lane the rights see, and `lane_share_guest_changed`. Brain status, the project catalog, changesets, the roster and screen streams never go to a guest.
- **Rate limit:** 200 envelopes per 10 s per connection.

`laneShareGuestCommandPrep.ts` enforces model/reasoning/mode locks (a new chat
starts with the guest's named value or the first allowed one, never a host
default), counts messages before the turn, checks ownership of drafts and
comments, and sets the verified author. `laneShareGuestScrub.ts` removes
owner-only card text, hidden model and machine names, history before the share
(item by item, by each item's own time), and DAEX's own files. File and diff
reads carry `refuseIgnored`; git reads carry `onlyLaneHistory`.

### The guest's client

- `laneShareGuestConnection.ts` never registers as a sync client, never touches a project database, and drops unknown envelope types.
- **Where a share opens** (`laneShareOpen.ts`): an accepted share of a repository the guest has open opens in that project tab's Work view (the tab in front, else another open tab of it, matched by `accountRepoScopeKey` of its origin, or the old address of a renamed repository through `sameRepositoryNow`). Any other share, and every invite not yet accepted, opens in its own top bar tab. The invite link, the Home row, Settings › Sharing and Accept all go through `openLaneShare`.
- **Work shelf** (`LaneShareGuestShelf.tsx`): "Shared with me", only the shares of this tab's repository (`RepositoryTab.repoKeys`); connecting only when the user opens a shared lane.
- **Share tab** (`LaneShareTabs.tsx`): a top bar tab like Chats or Music, one per share (`openTabs` in `laneShareGuestStore`, kept in sessionStorage for the window). Being on `/shared?grant=<id>` opens it; a share that ended, or another account's, has none.
- **`/shared` page** (`LaneShareGuestPage.tsx`, no project needed, also on the web): the share tab's page and where invite links land (`?grant=<id>`), handling signed-out, wrong account, the owner's own link, pending (Accept and open) and active. It has Clone this project.
- **Guest extras** (`LaneShareGuestExtras.tsx`): a welcome card the first time (who shared it, the role and what it lets them do), **Ask for more access** (one upgrade request at a time), and **Ask to wake** when the lane's computer is off (starts a cloud lane whose owner allows it, else asks the owner). The owner's daily guest minutes and the 12 wakes a day decide whether a guest may start a wake; the wake row is written before the wake in one conditional insert, so overlapping wakes can't pass the cap together, and a second wake within 3 minutes joins the first. A run a guest started is not cut off when the minutes run out: the computer's normal idle sleep ends it (a known limit, kept on purpose for now).
- **Shared chat** (`LaneShareGuestChatPane.tsx`): the real `AgentChatPane` with a `lane_share_guest` scope; every call goes through the guest connection. Locked controls show disabled with the reason. A send the owner refuses because the chat runs a model or mode the share does not allow (`lane_share_model_locked`, `lane_share_permission_locked`) becomes a draft for the owner when the guest has the drafts right, with a note on the share's page; otherwise the refusal shows as its sentence (a status, no Report, `chatNotice.ts`).

Invite links: `https://ade-app.dev/open?type=lane-share&id=<grant>` and
`daex://lane-share/<grant>` (`shared/deeplinks.ts`; `ade://` still opens). The
grant id (`ls_` + 32 hex) is an address only. Share links:
`https://ade-app.dev/open?type=lane-share-link&id=<lk_… or lo_…>` and
`daex://lane-share-link/<id>`; the phone hands them to a computer.

## Message author

`messageAuthor.ts` stamps `AdeMessageAuthor` (`{ kind: "host" | "guest",
userId, name }`) as `metadata.author` on user messages,
`DraftEntry.author` and `ChatThreadComment.author`.

- The host removes any caller-sent author and stamps its own; the guest's name comes from the directory, never the guest. An absent author is the host's user.
- A guest's text is a plain prompt: messages starting with `/` or `!` are refused (`lane_share_plain_text_only`), and no `@chat:` expansion runs.
- A guest's thread comment joins a send only when the owner names it in `includeGuestComments` with the body `revision` the owner saw. The tick itself is refused when the text changed since (`expectedRevision`).
- For a guest's message, the agent's text gets a note asking for a `Co-authored-by` trailer (`laneShareCoAuthorNote`), only with a trusted name.

## Moving a chat to the other person

The owner, or a guest with Collaborate, can move a chat of the shared lane with
its unpushed work to the other person's computer. Rules: `laneShareMove.ts`
and the directory README. The directory carries none of the move.

- `laneShareMoveService.ts` plays source, destination, receiver and packer.
- Consent lives on the receiving person's machine: refused by default, 15 minutes, single use, ended by revoke, leave, end or pause. One move per share at a time.
- The payload is a fixed field list (`parseLaneShareMovePayload`); no sign-in, token, provider session or secret moves.
- The bundle goes in 384 KiB chunks over the guest connection, ≤ 50 MiB, SHA-256 checked.
- `laneShareMoveChat.ts` lands it in a new lane on a new branch with git hooks off, in plan mode on a model this machine has, shared back by the receiving account. The source chat gets a `lane_share_moved` notice.

## Platform notes

CLI typing (`run.typeInCliSessions`) is a capability of the host machine. On
Windows, DAEX starts a CLI inside a shell without exec, so the host cannot tell
which program reads keys. The host computes `cliTyping`
(`laneShareCliTypingFor`); a Windows host stores the right as off, the owner's
switch is inert with the reason, and the guest sees "Typing into a CLI is not
available on this computer of <owner>." The host still refuses typed lines with
`lane_share_cli_typing_unavailable`.

The phone manages shares as the owner; a phone cannot join a share as a
guest. Each successful owner mutation records one `ade_feature_used`
(`feature: "lanes"`) on desktop and `ade_mobile_feature_used`
(`feature: "lane_share"`) on the phone; see [logging](../../logging.md).
