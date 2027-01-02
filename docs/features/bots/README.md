# DAEX Scouts

A scout is a helper the person keeps. Each one has a name, an animal face, one
home computer (one of the person's computers or DAEX Cloud), an optional
project, and one long chat with its own memory. Existing project CTOs carry
over automatically with their chat, memory and routines; new or unused projects
stay clean until the person opens the project's Scout tab (or ties a new scout
to the project from **+**). People make more with **+**, and a scout can make
one when the person asks it to in that chat.

A scout is not a lane or a subagent. Those are throwaway work for one task; a
scout stays until the person deletes it, and only the person can.

A Scout follows Chat: it uses the same sign-in as an interactive chat on its
computer. A Cloud Scout runs on a Claude or ChatGPT subscription the person
connected for every Cloud computer, or on an API key picked for it. Its settings
ask for one when neither is there. While that subscription's switch is off, a
Cloud Scout needs a key, Bedrock, Vertex AI, a custom provider or another
provider's model, because the plan then runs only in a CLI session and a Scout
is never one
([Claude and ChatGPT subscriptions on DAEX Cloud](../ade-cloud/README.md#claude-and-chatgpt-subscriptions-on-daex-cloud)).
Chats and CLI sessions a Scout starts follow the computer they run on
([Models and sign-ins](../automations/guardrails.md#models-and-sign-ins)).

The code name is `bot`/`bots`: types, files, IPC channels, routes, setting
keys and the CLI's `daex bots` alias keep it. Copy says "scout" through
`BRAND.BOTS_NAME`, `BOTS_TAB_LABEL`, `BOT_NOUN` and `BOTS_NOUN` (Swift:
`Brand.botsName` and the rest).

## Source file map

| Path | Role |
|---|---|
| `apps/desktop/src/shared/types/bots.ts` | Types and limits: `BotRecord`, `BotSummary`, `BotHome`, `BotBrain`, `BotStatus`, `BotGroup`, `BOT_REGISTRY_PARTS`, `BOTS_MAX_PER_ACCOUNT` (50), `BOTS_MADE_BY_BOTS_PER_DAY` (25), `BOT_ASK_MAX_HOPS` (3), `BOT_ASKS_PER_BOT_PER_DAY` (200), `BotsCallRequest`, `BotAskArgs`. |
| `apps/desktop/src/shared/botRegistry.ts` | Row keys (`bots.<part>.<id>`), `parseBotRows`, `parseBotPins`, `parseBotGroups`, a project CTO's id (`ctoBotIdFor`), a new id (`newBotId`), the default look. Pure; runs everywhere. |
| `apps/desktop/src/shared/botGroups.ts` | Pure edits to the account's groups (`bots.groups`): add, rename, reorder, collapse, delete, assign and remove members. |
| `apps/desktop/src/main/services/adeActions/actionPolicy.ts` | `botsCallRefusal`, `BOTS_CALL_READ_METHODS`, `BOTS_CALL_PERSON_ONLY_METHODS`: who may call what on a scout's home. |
| `apps/desktop/src/main/services/bots/` | Desktop side: `botCallRouter.ts` (a call goes only to the scout's home, with bounded per-method RPC timeouts), `botRegistryWrites.ts` (tombstone first, 50 cap), `botEventStream.ts`. |
| `apps/desktop/src/main/services/cto/botServices.ts`, `skillShelf.ts`, `aboutYouStore.ts` | One service set per scout (memory, learning, routines, the account copy); the shared skill shelf; "about you" notes shared by every scout. |
| `apps/desktop/src/main/services/chat/agentChatService.ts`, `scoutMirroredChildCards.ts`, `botHostPort.ts`, `botAskRelay.ts` | A session carries `botId`; `ensureIdentitySession({ botId })`; `acceptBotAsk` (holds replies until spawned child subagents / onward asks settle); mirrors blocking child subagent cards into the parent scout's composer queue; the seam to the brain; an ask's answer through the cross-scope outbox. |
| `apps/desktop/src/main/services/ai/tools/ctoOperatorTools.ts` | A scout's own tools: `listBots`, `askBot`, `createBot`, `updateBot` (core pack). |
| `apps/ade-cli/src/services/bots/` | The brain: `botRegistryStore.ts`, `botHostRouter.ts` (resolve, call, route by home, `chat.cancelStart`), `botScope.ts` (the bots scope runtime), `botMigration.ts` (each project's CTO becomes a scout; the computer whose open makes it is its home, unless the repository already named one in `cto.homeMachine`), `cloudBootBot.ts`, `botDeferredQueue.ts` (asks kept on disk for a resting cloud home until its queue takes them), `botStatusThrottle.ts` (status rows and notices, paced), `botAdoptChat.ts` ("Make this a scout"), `botTranscriptTransfer.ts` (full conversation transfer on moves and pre-release safety proof), `botComputerRelease.ts`, `botPush.ts`. |
| `apps/push-relay/src/accountSettings.ts` | The account settings rows the registry lives in; the 50-scout cap held in each write's own statement (`LIVE_SCOUT_GUARD_SQL`), and tombstones no client may remove. |
| `apps/desktop/src/main/services/analytics/ctoHomeProductAnalytics.ts` | Content-free product facts `scout_hosted`, `scout_ask` and `scout_purchase` ([logging](../../logging.md)). |
| `apps/ade-cli/src/services/bots/botsScopeRouting.ts` | A scout's own `daex` commands reach the bots scope (`isBotsScopeRoot`); lane, Git, PR and test commands refused there; what the person's client may do there (`botsScopePersonToolRefusal`); `BotSeatOwners` (a scout as the owner of its screen). |
| `apps/desktop/src/shared/botScreen.ts` | `BotComputerScreen`, the screen `computerView` names; `BOTS_SCOPE_PROJECT_ID`; `botScreenPin(home)`, the pin a client watches a scout's screen through. |
| `apps/desktop/src/shared/botBrain.ts` | Which models a scout runs on (`botMayRunOnProvider`), and the sentence when it can't: `botBrainRefusal`. |
| `apps/ade-cli/src/services/sync/botRemoteCommands.ts` | Sync commands `bots.list`, `bots.call`, `bots.registryWrite`, `bots.toolCall` (take over, hand back, input to its browser and screen) and `bots.screenSubscribe` / `screenUnsubscribe` / `screenStop` for the web client, the iPhone and other machines. |
| `apps/ade-cli/src/cliBots.ts` | `daex scouts` (alias `daex bots`). |
| `apps/ade-cli/src/services/remoteMcp/remoteMcpTools.ts` | DAEX MCP tools `bots_list` and `bots_ask`. |
| `apps/account-directory/src/cloud/botComputers.ts`, `botComputerRelease.ts`, `ctoCopy.ts` | A scout's DAEX Cloud computer (`kind: "bot"` launches; only that launch names a computer's scout, a client's `ade_bot_id` metadata is dropped); freeing a deleted scout's computer; the account copy and shelf reads that wake nothing. |
| `apps/account-directory/src/cloud/scoutTexts.ts`, `photon.ts` | Texting a scout: the number, the setup code, Photon's signed events, the daily limits, quiet numbers. |
| `apps/ade-cli/src/services/bots/botTexting.ts`, `botTextFormat.ts` | The texted scout's home: texts in, answers and questions out ([Texting a scout](#texting-a-scout)). |
| `apps/desktop/src/shared/ctoTailParser.ts` | Shared `User:` / `Assistant:` parser for `CtoAccountCopy.tail` (used for resting cloud previews and offline-home fallback). |
| `apps/desktop/src/renderer/components/bots/` | The Scouts tab, the scout page, `ProjectScoutSetup.tsx` (lazy per-project scout setup on `/cto`), `scoutSetupFields.tsx` (shared look/home/brain setup controls), `useBotCloudLaunch.ts` (follows a cloud start for the chat's wait line and the header's pill), `BotLookPicker.tsx` / `botTheme.ts` (inline animal & colour pickers and per-animal tinting), side panel and settings, the new-scout sheet, the avatar (`avatar/`). |
| `apps/desktop/src/renderer/components/bots/BotChildChatPage.tsx`, `botChildChats.ts`, `botsTabMemory.ts` | A chat a CTO scout started, read in the Scouts tab through the CTO's project copy, with its header; the Activity list's summaries it draws from; where the tab was, for a return. |
| `apps/desktop/src/renderer/components/chat/chatPrProjectOpen.ts` | Links in a scout's transcript: a PR opens its project's PRs tab (else GitHub); on the Scouts tab other pages open in the system browser. |
| `apps/desktop/src/renderer/webclient/adapter/bots.ts` | `window.ade.bots` on the hosted web client. |
| `apps/ios/ADE/Views/Bots/`, `apps/ios/ADE/Services/SyncService+Bots.swift` | The iPhone's Scouts tab and scout screens. |

## Where a scout is stored

The registry is account settings rows, scope `all`, one key per part that is
edited on its own: `bots.<part>.<botId>` with parts `bot` (name, look,
`createdBy`), `deleted`, `project`, `home`, `brain`, `mute`, `status` and
`read`. Two machines editing different parts never collide; the same part is
last writer wins. A delete writes `deletedAt` into `bots.bot.<id>` and a
`bots.deleted.<id>` tombstone; either is final. Never remove a scout's rows: a
removed key reads as never written, and an older copy could come back.

**A renamed repository has one CTO.** A project's CTO id is a hash of its
repository's address, and GitHub can rename a repository while some checkouts
keep the old address. A brain that proved the addresses (`repositoryKeys`)
lists them in the CTO's project note (`addresses`); `parseBotRows` then shows
the oldest CTO those addresses name and maps the other ids to it (`merged`).
Look a CTO up through `registry.get` or `registry.canonicalId`, never by
comparing ids or origins. `settleCtoHome` keeps its home the same at every
address: the person's newest choice wins, and a home that a project's open
claimed by itself never beats it. A delete covers every address.

**A local project gains its first Git remote.** On project open, the brain
looks up the local CTO by device and project ID. It adds the repository
address to that CTO's project note, so the same address map also handles a
duplicate created by an older build, and it keeps the local ID for the home
and main-selection rows. That home is written into the repository's scope too,
so the account copy and routing follow the same machine. A delete made before
the link carries to the repository address when its note still names this
folder or this repository; a CTO the person made after that delete stays, and
a folder later pointed at another repository does not carry the old delete.
Once the registry links the two IDs, the brain retags that checkout's Skills on
the shared shelf, retrying a retag that met a concurrent edit from the live
text. It keeps the latest shelf text even when the project folder contains an
older copy.

**Read the account before you write a missing row.** A new computer starts with
an empty copy of the account, where every row looks missing, and a write there
replaces the person's. `writeProjectCtoRows` writes nothing until
`registry.synced()` answers, and makes no CTO for a renamed GitHub repository
until this computer knows its addresses (2 minutes at most). A DAEX Cloud
computer makes no CTO for a folder with no repository.

**A project's main scout** lives in the sidebar's Scouts footer and `/cto`
(the new-chat page's `StartModeSwitch` offers **Chat · CLI · Lead**, while
`/cto` and `ProjectScoutSetup` keep `StartModeSwitch` for switching back to a
Work draft). Existing project CTOs carry over as main; new or unused projects
stay clean without auto-creating a CTO row on open, and opening `/cto` shows
`ProjectScoutSetup` so the person can create one when they want. `mainAt` in a scout's project note makes a scout main (the newest
wins, `projectMainScout`) or, as `null`, turns it off. The new-scout sheet
(defaulting **Main scout** on once loaded when the project has none yet) and
Project settings have the switch, on the desktop, the web client and the iPhone;
`daex scouts project <scout> --main` sets it. A deleted CTO is never made again
and runs nothing (`setCtoAccountCopyHooks` in `bootstrap.ts` refuses its turns
and holds its routines), and `/cto` offers a fresh project scout setup. A CTO's
note can't name another project (`planBotRegistryWrite`): its project is who it
is. Any scout can still work in any project it is asked to.
The choices for any other scout (`botProjectOptions.ts`) are this computer's
projects and the account's other repositories: one with no copy on this
computer is a choice too, as on the iPhone.

A delete takes the scout's data with it on every computer that has some.
Each brain's bots scope (`botScope.ts`, `purgeDeleted`) follows the registry
and, only for a scout with a `bots.deleted.<id>` tombstone, deletes its chat
and local child chats through the chat service's own delete (row, transcript,
cache, bound event triggers, pending asks; not kept in Recently deleted),
removes its synced `cto_copy` and archive chunks from the account vault
(`purgeBotVaultCopy`), and removes its memory folder, its working folder and
its own browser's folder with the sign-ins (`laneScreenData.ts`; a deleted lane
loses its own the same way). A
scout that moved away has no tombstone and keeps its old chat readable there; a
registry that could not be read names no tombstone. The chats need that
computer's bots scope up: a scout deleted while that brain was off still has
its folders there, so the brain boots the scope once to purge it; a computer
that never held the scout never boots for it. A tombstoned project CTO
(`cto_*`) is purged in its project runtime too (`bootstrap.ts`,
`deleteProjectCtoChats`, `.ade/cto/`, `cto_identity_state`, and its repo
`cto_copy` vault items).

A deleted scout's own DAEX Cloud computer is freed by the account server, not
by any app (`apps/account-directory/src/cloud/botComputerRelease.ts`, on the
minute cron), so a delete from any client, older ones too, frees it. It goes
only when every one of these holds: the computer was made by a scout launch
for that scout (`cloud_bot_computers.launched`; never a CTO home computer made
before scouts, which is a person's general computer); the push relay holds
the scout's `bots.deleted.<id>` tombstone and no live scout's `bots.home.<id>`
names that computer (`POST /directory/scouts/release-facts`, read-only,
directory secret); and it rests with every lane's work saved, or it never
joined the account and its own ended launch says that nobody used it, and it is not in a move, an update or a server job. One that
joined and has no current save is kept. One that never joined and may hold work
is no Scout's any more after one try: it stays in the person's list, and one email
tells them. The delete is the person's own
(`DELETE /cloud/instances/:id` logic, `deleteComputerAsAsked`), reason
`bot_deleted`, with `onlyIfRestedAt` from that rest, or under a claim
(`idle_deleting_at`) for one that never joined. So billing, backups and the
lists close as for a person's delete, and a wake or a join since refuses it with
nothing deleted. An awake computer is checked again once it rests; each
resting scout computer is asked about at most every 5 minutes. A scout that
moved off DAEX Cloud frees its old computer through its new home instead
(`botComputerRelease.ts` in `apps/ade-cli`, reason `bot_moved`, `keepChats: true`),
only after `proveConversationSafe` confirms the left computer's conversation is
readable from the new home or the account's saved chats; the account server
keeps that computer's saved chats and lane backups readable by the owner while
clearing its `@` menus, and purges kept data from earlier deleted launched
computers of the scout once the scout is deleted (either via `bot_deleted` or on
the minute cron).

Moving a scout (Move in Settings › Computer or beside the scout's computer in
its side panel on desktop and the web client; Settings › Computer on the iPhone) best-effort flushes the old
live home's latest account copy, writes its `home` row, then asks the new home
to take notes, routines, and the full verbatim conversation (`adoptAccountCopy`
with `fromHome` hint, importing saved cloud chats or the carried tail into the
new home's chat transcript; up to three tries). A DAEX Cloud home shows the
carried conversation immediately while resting and adopts the full copy when its
computer boots (`cloudBootBot.ts`, using fast initial sync and never overwriting
a home if the person moved the scout away while it booted). First messages sent
to an unmade cloud scout sync fast (`botHostRouter.ts` bounded fast-sync + live
`callOnMachine` delivery before falling back to the resting queue) while showing
what any cloud chat shows, with the same words and no card or status of its own:
the wait line under the chat ("Starting a new computer…", then "Computer is
awake · connecting…", then "Starting Claude…"; `useBotCloudLaunch.ts`,
`chat/cto/scoutStart.ts`), the queued bubble with **Cancel** under it, and, when
the start failed, the failed-turn line with **Retry** and **Details**. The
composer stays open for follow-up messages. Only the person's own Cancel, Put
back or Dismiss takes a waiting message back; one whose start failed goes again
in its place with the next start, and on the iPhone, words that never went move
to the chat's composer when it opens. While one message is kept, a newer one
waits behind it on that computer or in that browser tab (the iPhone does not
look at what a computer keeps). One that the account refuses for good (no credits, a
plan limit), or that waited a day, holds up no other: it shows with its reason
until the person puts it back, sends it again or dismisses it (`refused` in the
answer of `chat.heldStart`). A page opened again finds the start by
`GET /cloud/launches?active=1&botId=`. The scout's header has the same cloud
pill and card as a cloud lane's chat (`ScoutCloudHeaderButton`). When its
computer was deleted, a send answers `409 bot_computer_gone`: the home loses that
computer, a new one starts and the message goes once. A new computer makes a new
chat: until `bots.status` names it (`homeDeviceId`), a kept message waits, and a
message that names the old chat goes to the scout's chat there (`locateChat` in
`cli.ts`). The new-scout and Move sheets and Settings › Computer pick the size
while the computer isn't made yet (`ScoutCloudSize`, iPhone `BotCloudSize`):
Small unless the person picks another, kept as `sizeId` (and `shapeId` for a size with no
tier) on the cloud home and sent with the start. Afterwards Settings › Computer shows its size and changes
it. A scout that moved off DAEX Cloud while its computer is still there goes
back to that one (`CloudInstance.botId`), so the Move sheet shows its size
instead of asking. A size of the other kind (Standard or Full) moves the scout
to a new computer with its whole chat, memory, routines, texts and sign-ins; the
account server runs that move
([A move takes its scouts along](../ade-cloud/README.md#a-move-takes-its-scouts-along)),
and an older app that copies the files itself still gets 409
`bot_move_unsupported`. A turn that fails on its sign-in names the scout's own
computer, and the strip above the composer opens the settings page that signs in
there (`ChatPaneScope.openProviderSignIn`). Work already running on the old
computer stays there.
Activity lists the open PRs and the proof of the scout's chat and the chats it
started (`chat.listOutputs` on its home); on the iPhone a screenshot opens
through `chat.getImageDataUrl`.

An account holds at most `BOTS_MAX_PER_ACCOUNT` (50) live scouts. The clients
check first for a quick sentence; the push relay's settings write
(`apps/push-relay/src/accountSettings.ts`) holds the cap in the insert itself,
so two devices creating at once can't pass it. A new `bots.bot.<id>` past the
cap writes nothing: an older client gets `409` with the sentence (the iPhone
shows it), a brain's upload gets the item reason `scouts_limit`, drops the
write and this computer's row instead of retrying it, and the desktop's create
answers the sentence once the upload is back. The hosted web client shows the
same sentence, and so do a brain's own writes of a new scout (`bots.registryWrite`
and `bots.adoptChat` over sync, an agent's create), which wait for that upload.
Deleted scouts don't count; a deleted record written live again counts as a
new scout, and the relay refuses to remove a `bots.deleted.<id>` row.

### Pins

What the person pinned to the top of the Scouts list is one account row,
the same on every machine, the web client and the iPhone:

- Key `bots.pins`, scope `all`. Value `{ "v": 1, "ids": [ … ] }`, in the order
  shown (a new pin goes at the end).
- Each id is a scout id (`bot_…`) or a plain chat as
  `chat:<machineKey>:<sessionId>`, where `machineKey` is the account
  directory's key for the machine the chat lives on (desktop:
  `account.getLocalMachineIdentity().machineKey` for this computer,
  `pairedMachine.machineKey` for a connected one; web: the machine entry's
  `accountMachine.machineKey`). Neither part may hold a colon or a space.
- At most `BOT_PINS_MAX` (20). Read tolerantly (`parseBotPins`): an id this
  build can't read is dropped, a repeat keeps its first place, anything past
  20 is cut, and a value that isn't `v: 1` reads as no pins. `parseBotRows`
  returns them as `pins`, minus scouts that are deleted or unknown.
- A pin whose item is gone is not shown and costs nothing: a missing scout is
  dropped at read; a chat pin shows only while its machine lists the chat (an
  offline machine's pins come back with it). Deleting a chat from its menu
  removes its pin; "Make this a scout" turns the chat's pin into the scout's.
- Written through `bots.registryWrite` with `{ part: "pins", value }` (the
  whole list; last writer wins). It is not one of `BOT_REGISTRY_PARTS`, which
  are per scout: `readBotRegistryChange` / `planBotRegistryChange`
  (`botRegistryWrites.ts`) take a `BotRegistryChange`, which is a
  `BotRegistryWrite` or this. A build older than pins skips the row
  (`unknown_part`) and refuses the write.
- A new pin goes at the end; at most `BOT_PINS_MAX` (20) are held.
- From a terminal: `daex scouts pin <scout|chat-id>` and `daex scouts unpin
  <…>` (the person's terminal; DAEX MCP refuses both). The argument is a
  scout's id or name, a full `chat:<machineKey>:<sessionId>`, or a bare chat
  id, pinned under this computer's key (`machines.list`'s `isThisMachine`) or
  `--machine <key|name>`'s. They write the same `{ part: "pins" }` change
  through `botsRegistry.call` `registryWrite`, with the app's rules: a new
  pin goes at the end, gone scouts drop out, more than 20 is refused, a pin
  already held is a no-op. `daex scouts list` marks pinned scouts and prints
  the pins in order.

### Groups

The person can organize the Scouts rail into groups of scouts and plain
chats. Like pins, groups are one account row, the same on every machine, the
web client and the iPhone:

- Key `bots.groups`, scope `all`. Value `{ "v": 1, "groups": [ { "id":
  "grp_…", "name": "…", "collapsed"?: true, "members": [ … ] } ] }`, in the
  order shown. Each member is a pin id (`bot_…` or
  `chat:<machineKey>:<sessionId>`), and an item lives in at most one group.
  At most `BOT_GROUPS_MAX` (30) groups, `BOT_GROUP_NAME_MAX_CHARS` (36) per
  name and `BOT_GROUP_MEMBERS_MAX` (200) per group. `parseBotGroups` reads
  tolerantly: bad entries drop, repeats keep their first place, and
  `parseBotRows` drops gone scouts from members and maps a renamed
  repository's CTO to its one id.
- Written through `bots.registryWrite` with `{ part: "groups", value }` (the
  whole list; last writer wins) by the desktop and web clients. The write is
  accepted only when every group and member reads back, and the whole JSON
  row stays within the account settings relay's 16,000-character value ceiling
  (`BOT_GROUPS_ROW_MAX_CHARS`); edits over a limit are refused before writing,
  not silently truncated. The iPhone reads groups and shows them read-only in
  its Scouts list.
- Deleting a group removes only the group; its scouts and chats stay and
  become ungrouped. Moving an item into a group unpins it so it visibly
  lands in the group; the rail shows each item once, in this order: Pinned
  (scouts and chats mixed, in pin order and regardless of group), each group
  in its order (its members in member order; collapsed groups stay on
  screen), then the rest (ungrouped scouts waiting on the person first, then
  the most recent, then ungrouped chats). A search hides empty groups.
- The rail (`ProjectlessSidebar.tsx`, with `railModel.ts`, `RailRows.tsx`,
  `railMenu.ts`, `useRailActions.ts` and `rail.css`) uses the project
  sidebar's solid surface and hairline, with full-width flat sections and
  dense rows (avatar, name, one status line) in selected, hover, offline and
  "needs you" states; no floating cards or side gutters. A group's header
  toggles its fold, its ⋯ menu renames, reorders or deletes it, and dragging
  a header onto another group reorders groups. Dragging a scout or chat (or
  the whole multi-selection) onto a group card files it there; dropping on
  Pinned pins it and dropping on the ungrouped cards removes it from its
  group and pin.
- Right-click (or ⋯) on a scout: Pin/Unpin, Rename, Mute/Unmute, Move to
  group (existing groups, New group…, Remove from group), Mark read, Open
  settings, Delete… (with confirm). A plain chat's menu keeps its actions
  (Rename, Pin/Unpin, Move to group, Make this a scout, Stop, Open in the
  Browser tab, Copy chat ID, Archive/Unarchive, Delete…).
- Multi-select: Cmd-click (Ctrl-click on Windows/Linux) toggles a row,
  Shift-click selects the range from the anchor across the visible rail
  order, and Esc clears. The toolbar over the list runs Pin/Unpin,
  Mute/Unmute (scouts), Move to group and Delete on the selection;
  right-clicking a row in a multi-selection opens the batch menu for the
  whole selection (Pin/Unpin, Mute/Unmute, Move to group, Mark read, Stop,
  Copy chat IDs, Archive/Unarchive, Clear selection, Delete N…). Deleting
  any mix of scouts and chats asks once, names how many of each, and then
  writes each scout's tombstone and record through the desktop window's own
  registry write (`deleteBotAsPerson`): only the person deletes a scout, and
  the action bus and `daex scouts delete` still refuse. The iPhone Scouts list
  uses the same compact rail language (24 pt still avatars that stay on the
  small asset path, flat full-width rows, one status line with a plain state
  dot, compact section headers) while keeping its lazy split lists and cached
  reads.

### Where Scouts is reached, and making one

The project sidebar's footer has a Scouts item after History, and the home
page has a DAEX Scouts button after "Chat without a project". Both open
`/bots` and show the needs-you count. Their icon is up to three of the
person's own scouts as 16 px stills, the one that needs them (or the newest)
in front (`BotsCluster`, keyed by `useBotFrontFacesKey`, so a scout's
activity never redraws it); a fixed fox, owl and bear before they have one.

The tab remembers where it was. Going back to a plain `/bots` from another tab
(the top tab, the sidebar item, closing a New Tab) opens the scout or chat that
was open (`botsTabMemory.ts`), and the chat's own scroll memory puts it where
it was: at the bottom when it was at the bottom. A link to a scout or chat wins,
a scout deleted meanwhile shows the plain Scouts page, and a sign-out or a change
of account forgets it (memory only, `registerAccountOwnedCache`). The iPhone's
Scouts tab keeps its own navigation stack across tab switches.

A chat a CTO scout started (Activity, Now) opens inside the Scouts tab at
`/bots/<id>/chat/<session>` (`BotChildChatPage`). It reads through the CTO's
project copy on its home (`useBotHomeProjectPin`, the runtime the scout runs
in), not the project-less chats page, which cannot see a project's chats: that
page showed "New chat" and a blank pane for up to a minute while it retried
"not found". The title and first draw come from the summary the Activity list
already read (`botChildChats.ts`, memory only, the account's). Its header is
the scout page's own (`.ade-cto-header`, same height and wash): a pill
centred on the column reads "<title> in <project>", with Back to the scout
(same scroll, through the tab's memory) at the left and Open in Work at the
right, which brings that same project copy (local or on another machine) to
the front and opens the chat in its Work tab. Other scouts' chats use the old
page. A CTO's chat always stays on this page, since the old page cannot read
a project's chat: a copy slower than 5 s shows "Still looking", and a resting
DAEX Cloud home's chat opens once the home is live again (reading never wakes
the computer). A bare `#123` in the transcript is asked of GitHub first, so an
issue opens as an issue. The iPhone lists
these chats in Now without opening them.

The rail is one scroll column of flat sections on the project sidebar's
surface: Pinned, each group, Scouts (ungrouped), then Chats (ungrouped).
Scouts in the rest are in `botRestOrder`: waiting on the person, then the
most recently active. Pinned and grouped items show in their section only.
The rail names a computer only when its chats can't be read.

A scout's page draws the chat its registry status names at once
(`registrySummary`) and asks its home behind it (`ensureSession`); a send waits
for that answer. Only a scout with no chat yet shows "Opening…".

On the iPhone, a scout's bookkeeping between two messages (notes, to-dos,
schedules) is one grey line; a tap lists each item (`CtoNotesModel` in
`CtoChatChrome.swift`). A failure keeps its own line. On the iPhone Duo's open
screen the list and the scout sit side by side, and the app's tabs, Scout info
and settings share the side rail (`ScoutsRoot` in `DuoHome.swift`); a fold keeps
the open scout.

In a narrow window (under 768 px) the rail overlays the pane. Opening a scout
or one of its chats puts the rail away, and a button in the page's top-left
corner brings it back (`PersonalChatsShell`, `.ade-bots-content-list-btn`).

A scout's Settings are the CTO's Settings page (`BotSettings.tsx` around
`CtoSettingsPage`; see [CTO › Settings](../cto/README.md#settings)) with the
scout's Workspace sections (`botSettingsSections.tsx`: Computer, Project,
Notifications, Delete). The Scouts shell mounts its own sidebar slot
provider, so the settings rail replaces the Scouts rail while it is open (the
rail stays mounted, hidden, and its sponsored card stops). Name, look and
personality are one registry record; each write is built from the newest
copy in the store, so two quick changes do not undo each other. On the
iPhone, `BotSettingsScreen.swift` and one file per page (`BotLookPage`,
`BotBrainPage`, `BotMemoryPage`, `BotRoutinesPage`, `BotInstructionsPage`,
`BotWorkspacePages`) reuse the CTO's memory editors, routine rows and
instructions editor through `CtoMemoryHost` and `CtoRoutineActions`.

The new-scout sheet, with DAEX Cloud picked, says how many of the plan's cloud
computers are in use (`cloudAccountComputers` on the account as already
read). When all are in use it says so, Make it is off, and Upgrade opens the
plan row in Settings.

"Make this a scout" on a plain chat's menu (its row, or the ⋯ in its header)
opens the same sheet named after the chat, its home fixed to the chat's
machine. It calls `window.ade.bots.adoptChat({ target, sessionId, name, look })`
for `{ botId }`; a build without it says "Needs an update on <machine>". The
chat leaves the list and the scout's page opens. From the person's terminal
it is `daex scouts adopt <chat-id> --name "…"`, run on the chat's computer
(`bots.adoptChat` on its brain); an agent, a connected app and another
machine's brain are refused (`botsAdoptChatRefusal`), so a chat elsewhere is
adopted there or from the app.

A scout's memory and chat live on its home. A project's CTO keeps its project
runtime. Every other scout lives in the brain's **bots scope**: state at
`$ADE_HOME/bots/state`, memory at `botMemoryRoot(state, botId)`, a working
folder at `$ADE_HOME/bots/workspaces/<botId>`. The scope boots only when this
machine hosts such a scout. The account copy (vault kind `cto_copy`, key
`bot.<id>`) carries memory between homes and is what screens read for a
resting DAEX Cloud scout.

### A scout's own commands

A scout's chat in the bots scope runs with `$ADE_HOME/bots/state` as its
project root. The CLI's first step, `projects.add(<that folder>)`, answers
`BOTS_SCOPE_PROJECT_ID` and registers nothing (no project row, nothing in any
project list, nothing on the account), and a call with that id goes to the bots
scope's runtime only while it is up: a computer that hosts no scout answers
"No scout lives on this computer", never boots it. Only a chat that lives in
that runtime (a scout's chat, its child chats, the shells they start) reaches
it; the person's own client (trusted role, no chat: this computer's DAEX or
another of their computers over its paired link) may watch, take over, hand
back and stop the browser and the screen of a scout that lives there and
nothing else; another machine's agents and
brains and every other caller are refused. Inside, the ordinary request handler and action policy
decide. Lane, Git, PR and test commands are refused with the scout's way (start
a lane in the project with `createLane`).

Every scout runs on the CTO's providers (`CTO_LIVE_REDIRECT_PROVIDERS`:
Claude, Codex, OpenCode, Copilot and Antigravity, the ones whose chat takes a new
message mid-turn), wherever it runs: a project's CTO in its project runtime
and every scout in the bots scope alike. OpenCode in the bots scope was
checked live on 2026-12-03: the scope admits a scout's own commands only by
the chat they name, and an OpenCode scout's shell carried `ADE_CHAT_SESSION_ID`
and `DAEX_CHAT_SESSION_ID` equal to its own chat id (set per session,
`openCodeSession.ts`). The chat service holds the line by the chat
(`ctoMayRunOn`); before a chat exists the pickers, `updateBot`, `daex scouts
brain` and the registry use `botMayRunOnProvider` / `botBrainRefusal`
(`shared/botBrain.ts`).

### A scout's screen

A scout owns a screen of its own on its home, keyed by its id where a lane's
screen is keyed by the lane's: the same seat service, lease, proof, streaming
and takeover ([Mac Desktop](../mac-desktop/README.md)), one X server and one
browser profile per scout on Linux, one virtual display per scout on a Mac;
Windows has one private seat per PC, shared with lanes as before. `daex screen
…` in the scout's chat acts on it with no lane to name (the chat's session id
says which scout; a child chat acts on its parent scout's screen). Its state
lives under `$ADE_HOME/bots/state/.ade/cache`. Nothing starts because a scout
exists. With nothing open, watched or recording, the screen stays warm five
minutes after its last use (`SCOUT_SCREEN_WARM_STANDBY_MS`; the idle sweep
stops it), so the next turn skips a cold start; a window left open keeps it until an hour passes with nobody
watching (as for another machine's work copy); a deleted or moved scout and a
stopping brain take it with them (no hand-off across a restart).

`bots.call` `computerView` answers `{ botId, sessionId, laneId, toolUse, owner,
platform, screen, browserRoot? }`. `owner` (`BotComputerSeat`) says whose tools
they are and which runtime serves them: a scout's own (`ownerKind: "bot"`) or,
for a project's CTO, its lane's (`ownerKind: "lane"`). Route by `owner`, never by
the scout's kind. `screen` is a `BotComputerScreen` or null and is read from what
the seat service already holds (no helper started, no screen made). A resting DAEX
Cloud home (or one this client has no connection to) answers `{ resting: true,
screen: null }` from `botCallRouter` without waking it.

Watching it takes one route for every home. A desktop addresses the screen
with `botScreenPin(home)`: on this computer a local pin whose root is the
`daex:bots-scope` sentinel (main maps it to `BOTS_SCOPE_PROJECT_ID`, nothing
registered), on another machine a remote pin with that project id. Its tools
go there like any project's, and only its tools: `botsScopePersonToolRefusal`
lets the person's DAEX app (by its client name, no chat) run `mac_desktop.*` for
a scout that lives there and the tab, live video (of a tab, never a lane's app)
and take-over actions of `work_tools`, and
`runtimeEvents.subscribe` carries `PERSON_TOOL_EVENT_TYPES`. The web client and the
iPhone use the home's sync connection: `bots.screenSubscribe { botId,
subscriptionId, viewerLabel? }` streams to the socket that asked (the frames
are the same `macDesktop.streamRecord` / `streamEnded` pushes), and
`bots.screenUnsubscribe { subscriptionId }` and `bots.screenStop { botId }`
end it. A screen nobody opened answers a sentence; watching never starts one.
Everything else a lane's tools take over sync (start, take over, input, browser
tabs with their live video and control grants), and the answer to the scout's own
size request card (`cloud.answerTierRequest`), is `bots.toolCall { botId, action, args }` with an action of
`BOT_TOOL_ACTIONS` (`shared/botScreen.ts`): the person's own devices only, the
same handlers, and the screen and chat always come from `botId`, the device from
the socket's pairing. The web client
(`scoutToolCommands.ts`) and the iPhone (`SyncService+Bots.swift`) rewrite the
lane command into it, so the panes are a chat's own.

**A scout's id is its tools' owner.** Every scout without a project shares the
bots scope's one lane, so holds, screens and the lane state go by the scout's id
(`runtime.seatOwnerOfChat`). By the shared lane, taking over one scout's screen
would stop every scout on the computer.

On a home with no desktop app attached, `daex browser open` puts the page on the
scout's own screen (it starts the screen), and `daex browser status` and the
page commands say so instead of only "unavailable": an agent that read just that
word stopped the task. On a Mac that browser is a new copy of the person's
default one, so a Safari copy has their Safari sign-ins. With the desktop app
attached, a scout browses in DAEX's browser. The doctrine
(`IMMUTABLE_CTO_DOCTRINE_LINES`, "Your browser") tells every scout it has
`daex browser`, to read the daex-browser skill first, that it shares the
person's one signed-in profile (no profile per scout), and never to post, buy,
send, sign up, accept or change settings for the person unless asked. No scope
gate blocks it: `browser` is not in `PROJECT_ONLY_DOMAINS`.

The scout's side panel (`BotSidePanel.tsx`) has a Browser tab and a Screen tab
beside Activity, Apps and Memory (`BotComputerTools.tsx`): the chat's own panes,
so start, watch, take over and stop work there as in a chat. An open tool fills
the panel: one row of tabs with Take over at its end, then the page. Any other
tool the scout has open (iPhone, Android, an app) gets its own icon tab. A home
too old for `owner` keeps the watch-only view (`BotScreenWebView.tsx` on the
web). `/bots/<id>?tool=browser` opens a tool.

One press takes a tool over. The hold on the brain stops the agent, and the
window that took it (`useToolHoldTakenHere`) also gets the pointer: the lease of
a private screen, or the live picture of a browser page. Its hand back ends both,
and so does Esc or the picture's own button. On the phone, iOS closes the link in
the background, so the viewer asks for the pointer again after the link is back
(`startGivenControl` in `WorkToolsSheet.swift`).
Another window or phone that shows the same tool only watches. A page the scout
handed over for a sign-in opens at once, in control. An idle scout goes on at
once when the person hands a tool back: DAEX starts its turn with the note
(`noteHandBack`), and the scout ends it quietly when no work waited.

The web client gets a scout's chat as pushes too (`webclient/adapter/bots.ts`,
`onChatEvent`). Its adapter answers a no-op for a method it does not have, so
"does this method exist" is always yes there: ask for an answer instead.

A home of the person's own that this window is not connected to says "Not
connected" with Connect when the account list has it online
(`awakeHomeMachine`), and "Machine offline" only when it is off.

A message to a resting DAEX Cloud scout wakes its computer. The page then joins
that computer while the scout works (`useJoinBusyCloudHome`), so its cards and
its live screen work. The join never wakes a computer. The iPhone does the same
from one read of the account list (`pairRestingCloudMachine`).

The iPhone keeps a scout chat's live stream in `BotChatStreams` only
(`chatScope: "bot"`). The general code that subscribes every open remote chat
again after a wake must skip it (`botChatId(for:)`): it asks as a `personal`
chat, the host refuses that, and the refusal removes the good subscription, so
the chat stays on "Thinking".

### A scout asks before it buys

A scout's `built_in_browser` clicks and keys, and its `mac_desktop` clicks, keys
and typing, run through `purchaseQuestions.run` (`adeRpcServer.ts`). It stamps
`purchaseGuard` (a caller's own is dropped). The browser or screen then reads
what the press would hit (`shared/purchaseGuard.ts`): a control whose name
commits money, or a vaguer one ("Confirm") on a page that takes a payment. It
presses nothing and answers `purchase`, and the person gets a card in the
scout's chat with the button, the site and the total.

- Only the person can answer the card, and only in the DAEX app
  (`isUserOnlyConsentCard`, `byPerson`). One yes is one
  press of that button at that total; a changed total asks again.
- The command waits 100 s. After that it ends with "run it again", the card
  stays open 12 hours (also after the turn ends: `cardOutlivesTurn`), and the
  answer wakes the scout. A late yes is good for 15 minutes.
- A card that DAEX closes is no "no": after a Stop, a hand back or a closed
  runtime, the scout looks at the page and asks again if it still has to buy.
- Local pages (`localhost`) never ask in a browser.
- It reads buy words in English and the usual buttons in German, French,
  Spanish, Portuguese, Italian, Dutch and Japanese. In the person's own attached
  browser, a click by coordinates into a payment frame from another site is not
  checked; a click on a named element is.
- It stops a scout's mistake. It is no wall: a page can name its button "Next",
  and a script the scout writes itself does not pass here.

From the person's terminal on the scout's home, `daex scouts screen stop
<scout>` stops it: the brain's `bots.screenStop { botId }` runs the same
`bots.screenStop` sync command the web client and the iPhone send
(`runBotsRemoteCommand`), so it never boots the bots scope and answers the
same sentences. It is the person's only (`botsScreenStopRefusal`: no chat,
agent, run or connected app behind the terminal, the trusted role, this
computer); DAEX MCP refuses it like `adopt`. A scout that lives on another
computer is stopped there or in the app.

## Calling a scout

Every call goes to the scout's home (**Built for remote machines** in
`CLAUDE.md`). The brain's `BotHostRouter` resolves the home as local, another
machine, DAEX Cloud, none, deleted or unknown. `bots.call` runs only on the
home itself; `bots.route` (brain, local callers) and the sync command forward
it there. Policy, from `botsCallRefusal`: reads and `ask` are open to anyone
on the account; delete is the person's only, in the DAEX app; the rest needs a
person or the CTO role; another machine's brain may only read and ask.

Over sync, only the person's own phone or browser (the host's pairing record,
`isInteractiveControllerPeer`) is the person: it may write the registry, make
a chat a scout, watch or stop a scout's screen and send any `bots.call`. Any
other paired peer only reads and asks, on both sync ingresses.

A card only the person may answer (an MCP app's tool call, a secret, DAEX
Cloud and MCP server approvals; `isUserOnlyConsentCard`) is answered over
`bots.call` by the person's own client only (`nonUserConsentCardBlockReason`):
the desktop's local or paired connection, or the person's own phone or browser.
Agents get `user_only`. A home older than 1.2.139-beta.14 refused the person
too; the desktop, web (`botCallRouter.ts`) and iPhone (`SyncService+Bots.swift`)
turn that refusal into "update DAEX on that computer".

Reading a resting DAEX Cloud scout never wakes it: screens read the account
copy and the saved chat. Only doing (a send, an ask, a run) wakes it.

**Event triggers.** A scout asked to watch for something outside DAEX makes a
webhook or email automation bound to its own chat (`daex automations webhook
create --in-this-chat`, run from the scout's chat; in the bots scope its rules
are machine-local). `bots.call` `listEventTriggers` (a read) answers only the
rules whose `chatSessionId` is the scout's chat; `setEventTriggerEnabled` acts
on one of those; `testEventTrigger` and `deleteEventTrigger` are person-only (a
test wakes the scout past its cooldown, so no agent sends one through here).
`tidyMemory` through `bots.call` is the person's Tidy now and person-only too;
the scout's own `tidyMemory` tool runs its model merge pass only on a turn the
person typed.
The scout's Routines page draws them (see the CTO doc, "Event triggers").
A cloud scout's relay deliveries wake its resting computer like any hook.

### Messages, pictures and proof

- A message to a busy scout joins its running turn. `botHostRouter` and
  `PersonalChatScope` send with `routeActiveToSteer`, for every chat provider.
- A scout's chat is not in a project. Its uploads and picture reads go to the
  scout's home through `bots.call`, never to a project's `chat.*` action.
- Proof that a reply cites (also proof a child chat filed) is read with
  `chat.listProof` and `chat.readProof` on the home. Desktop and web use
  `botProofReader.ts`; the iPhone uses `fetchBotChatProof`.

### When a scout asks before it changes something

`runMachineAction` classifies every action from `ADE_ACTION_ACCESS`
(`classifyAdeActionForScout`, failing closed on unknown actions): declared reads
run at once, except sensitive personal-data reads (`SENSITIVE_READ_ADE_ACTIONS`:
`messages.*`, `mac_apps.*` data reads, `passwords.*`, `built_in_browser.messages*`),
which ask with `"Access on <machine>"`. Declared writes and unknown actions ask
with `"A change on <machine>"`. Both require a `purpose` in plain words; the
card shows the scout's face, "<name> wants to <purpose>.", and a quiet line from
the app naming the computer and action. One exception: `chat.setSpawnKind` on a
chat whose parent is the caller runs with no card (read first with
`chat.getSessionSummary` on that machine: the caller's own id here, its
`remote:<device>:<id>` there); turning reports back on for a chat the person
took over still asks. A no-card switch carries `actingAgentSessionId` (set by
the tool, never the model): on "peer" the chat records a release, not the
person's takeover, and on "subagent" the chat refuses if the person took it
over after the check. The CTO's own shell may likewise run `daex chat demote <child>` on
its direct children; the runtime stamps the same marker.

### Texting a scout

Anyone signed in can text one scout of their choosing from the iPhone's
Messages app. The numbers are Photon's shared iMessage lines: 25 people on
Photon's free plan (`SCOUT_TEXTS_SEATS`), and nothing is offered to anyone else
once those are taken.

- **What an account sees** is the server's answer, `GET /cloud/scout-texts`:
  `hidden` (switched off, or no spot left: every client draws nothing), `off`,
  `pending`, `on`. A `problem` (a green text, no code, another sender, ran out
  of time, the day's limit) says why the last text didn't count.
- **Setup is in the chat.** A one-time note at the top of the scout's profile, drawn
  as a lock screen with the scout's first text on it, and Settings › Texting both
  send the scout a message as the person (`scoutTexts.ts`, `BotTexting.tsx`,
  `BotTextingPage.swift`); asking the scout in words does the same. They are offered
  only where the scout's home says it can text (`BotStatus.texts`, which an updated
  home adds to its scouts' rows by itself); Settings says why when it can't. The scout runs
  `daex scouts texting setup`, which raises a card (`shared/scoutTexting.ts`,
  `ScoutTextingCard.tsx`, `WorkScoutTextingCard.swift`), drawn as the text
  thread it turns into (`textingScene.tsx`, `TextingScene.swift`). The person types their
  number into it, and that goes from their app to the account server, never
  through the scout: a scout can't pick which phone may text it, and only the
  person can answer the card (`isUserOnlyConsentCard`). Their first text carries
  a 6-digit code (20 minutes), so nobody can hook up someone else's phone, and
  only a phone that sent one is held: until then the newest setup has it. The
  scout answers with its contact card, and its computer closes the card. Another
  scout can take over at any time: the line stays the same, and it sends its own
  card. With `SCOUT_CALL_CARDS` on, the card also has the scout's own call
  address and a “Call in DAEX” link, which keep reaching that scout
  ([voice calls](../sync-and-multi-device/ios-companion.md#voice-calls)). The
  iPhone app's Add to Contacts makes the same card for any scout.
- **The scout can check it.** `daex scouts texting`, from a scout's own chat, says
  whether it is on, what went wrong and what to do next (`scoutTextingReport`).
- **A text in** reaches the server as a signed Photon event. It is matched by a
  keyed hash of the phone, only from iMessage, then put on a webhook relay hook
  that the scout's home drains (`bots.texting`, the account settings row, names
  the scout). A DAEX Cloud home at rest wakes for it. A home that doesn't pick
  it up in 3 minutes gets the person one "My computer looks off right now".
- **An open page says a text is waking its scout.** The server wakes the computer
  and tells no window, so the shown page of a resting scout reads when it was last
  texted, every 3 seconds (once a minute while texting is not on for that scout).
  A new text joins the computer at once and draws the chat's own working line: "Got
  your text, waking up…", then "Reading your text…", until the turn starts
  (`useScoutTextWake`; `watchScoutTextWake` on the iPhone). A wake that never comes
  ends the line after 90 seconds, without a word. One text draws the line once, also
  when its page closes and opens again, and a turn that runs keeps its own line. The
  iPhone tries the computer again until it answers, or until the line ends.
  `lastTextAt` is null until they text this scout: the text that turned texting on,
  and one to the scout before a switch, wake nothing.
- **When a text can't be handed on.** Photon delivers in order and turns a
  destination off after 20 failures, so a 503 (send it again) is only for a
  failure that passes, for 5 minutes at most. Otherwise the text is dropped and
  the person is told "I missed your last text. Can you send it again?".
- **An answer out** is the last message of the turn that read the text, as
  plain text in at most 5 bubbles (`botTextFormat.ts`). A `replyNow` goes at
  once; a child or another scout reporting back within a day of the last text
  goes too. `daex scouts text "…" [--file <path>]`, from the scout's own chat,
  sends a picture or something sooner. An answer that couldn't go out is kept on
  the home (`texting.json`) and tried every 5 minutes for 6 hours.
  Claude can end a turn with a text unread and answer it in the next one; it says so
  when it starts on it (`command_lifecycle`), and that turn's last message goes out too.
  Until then the text is owed nothing.
- **A lost text or a failed turn** is told once the scout has been quiet for 25 seconds,
  so a retry, or Claude getting to the text after all, comes first. Claude starts on a
  waiting text as soon as a turn is over, so one that still waits by then went with
  Claude's queue: "I missed your last text. Can you send it again?" ("an earlier text"
  when newer ones came since). A restart ends that queue for certain, so then it is said
  at once. A failed turn that no later turn made up for is "I ran into a problem and
  couldn't finish that", with a link, and covers a text lost with it. A turn that says
  nothing, such as DAEX making room in the conversation, makes up for nothing. A text
  taken back in DAEX, or stopped there, is not mentioned, nor is a failure once the person
  goes on in the scout's chat there: they see it, and that answer stays in DAEX.
- **Questions** go out one at a time with choices to tap. A card only the person
  may answer (`isUserOnlyConsentCard`), or one that asks for a secret, is never
  asked or answered by text: the text links to the scout in DAEX. A text that waits
  behind a question goes before any newer one (`sendHeld`). When the chat doesn't take
  it, the newer ones wait behind it for up to three tries, 15 seconds apart; then the
  person hears that it didn't go, and the others go on. When the scout's chat doesn't
  open at all, the texts that wait are tried again after 15 seconds, 1, 5 and 15 minutes
  (`HOST_RETRY_MS`; a cloud computer stays up or wakes for it, and a restart keeps the
  count); then the person hears it. A text belongs to the scout it was sent to: when
  texting moves to another scout while one is on its way, no other scout gets it.
  Setting texting up again starts clean too, since it can be another phone: no answer or
  failure from before goes out, and no text from before goes in, unless the scout's chat
  already took it (its answer stays in DAEX). The scout's computer may hear of the new
  setup late, so the server names each setup by the time it was made (`at`, the same as in
  the `bots.texting` setting; `scout_texts.set_up_at`): the line's connect tells it, every
  text says which setup it came in on, and every send carries it and is refused for an
  older one, with the same phone too. A question the scout still
  waits on is asked again at the first text, which can't reach the scout before it is
  answered. Signed out, an answer waits for the sign-in, up to 6 hours. A computer forgets
  what it kept for a scout a minute after the scout moved to another one (`LEFT_MS`).
- **Limits.** 200 texts a day each way. `STOP` turns it off. After 10 and 14 days
  with no text a warning email goes out, and on day 15 the number is given back.
  Deleting the texted scout gives it back too, from any of the person's computers.
- **Switch.** `SCOUT_TEXTS` on the account Worker: unset is off for everyone, a
  comma-separated list of user ids is only them, `all` is everyone. It also
  needs `PHOTON_API_KEY`, `PHOTON_PROJECT_ID` and `PHOTON_WEBHOOK_SECRET`, and a
  Photon webhook destination for `/cloud/scout-texts/webhook`.
- **When spots run out.** At 80% and 100% of the seats the owner gets a Sentry
  issue (`scout_texts.seats_low`, `scout_texts.seats_full`) and `ade_scout_texts`
  carries `seats` and `missed` (a day someone was not offered it) to PostHog.
- **Kept.** The phone number and the person's name for the scout are sealed; no
  word of a text is stored on the account server or logged, and the relay holds
  one only until the scout's home takes it. Texts pass through
  Photon and Apple, which the privacy policy says.

### Asking a scout

An ask is a message into the scout's chat with a note saying who asked. With a
reply address, its final reply goes back to the asker:

- From a scout's chat: the `askBot` tool. The answer comes back as a message.
- From any chat or terminal: `daex scouts ask <scout> --text "…"`. In a chat
  the answer comes back into that chat; `--wait` prints it instead (polls the
  scout's chat every 2 s, 10 minutes by default, exit 1 on refused or timed
  out).
- From an app on DAEX MCP: `bots_ask` (waits for the answer).

An ask passed from scout to scout more than 3 times is refused, and one scout
takes at most 200 asks a day. Asks wait in the scout's chat (`pendingBotAsks`)
and start one at a time. A chat that rested through a brain stop still takes
them (the ask's send reopens it), and at start each chat that still owes an
answer (`bot-asks.json`) drains its queue without waiting for a new ask, except
one the person closed or archived. An ask never goes ahead of the continue of a
turn a restart cut off, nor past a question card the restart left open.

### Handoff rows and who sent a message

Both sides of an ask are drawn from what the host already stamped on the
transcript (`apps/desktop/src/shared/chatHandoff.ts`; iOS mirrors it in
`apps/ios/ADE/Views/Work/WorkChatHandoff.swift`). Nothing is stored on the
side and nothing polls, so a reload, reconnect or replay draws the same rows.

- **The asker's side.** Each `askBot` / `bots_ask` call draws one line
  (`ScoutHandoffCard`) in any chat: Work, personal, or a scout's own thread:
  the scout's face and name, the question, a state badge and a way to its
  thread. A click opens the whole question, the answer and the reason.
  Its state comes from the call, the `botReply` message with the same
  `requestId` (newest wins, so a second delivery never adds a row) and the
  asked scout's live status: Sending, Waking (its DAEX Cloud computer was
  resting), Working (with elapsed time and the scout's activity), Needs you
  (amber, "Answer"), Replied (the answer; desktop folds a long one), No reply,
  Couldn't answer, Not sent. While it waits on the person the amber "Answer"
  stands in for the badge. A `bots_ask` that stopped waiting while the scout
  is idle reads No reply ("Stopped waiting after 10 minutes…"); an ask still
  waiting after a day goes quiet ("No answer yet") at that moment, from one
  timer per waiting row. `bots_ask` results are read in DAEX MCP's shape (a
  `[project: …]` line above the JSON, or `structuredContent.result`;
  `daexToolResultRecord`). The ask's group stays in the thread after its turn folds.
  The ↗ (or "Answer") opens the scout; desktop then shows "Back
  to <chat>" in the top bar (`HandoffBackPill`, memory only), and iOS pushes
  the scout screen so Back pops to the chat. `askBot`'s result names the
  scout it went to (`botId`, and `name` for an ask by name); an older ask by
  name finds the one scout with that name.
- **The receiver's side.** A message another scout, chat, agent or the CTO sent
  (`metadata.sentBy`, `metadata.agentRelay`) is one folded row that names
  the sender, then the first line of the text, then ↗ to the sender's thread
  (`useChatSender` on `FoldedMessageRow`): "Release Scout  Can you
  double-check…", ""Fix login race" (Mac mini)  …". A sender on another
  computer (or any chat when this computer has no account key, as in the
  hosted web client) names that computer and has no link; until the key is
  read, a chat sender shows neither. iOS links a chat only when the host's
  key is known to match. A deleted scout keeps its
  name with "(deleted)"; on a scout's own page its rows have no link to it. A
  message the CTO sent for the person stays their bubble, with a small crown
  beside it. iOS draws the same rows (`WorkProvenanceMessageRow`) and never
  splits them into pieces. The host's sender note stays in what the model reads
  and is stripped from what the person reads (`withoutMessageSourceNote`), only
  on a message the host marked as another sender's (`hasMessageSource`), so a
  person's own text that starts the same way stays whole.

## Agents and scouts

- An agent may list, show and ask scouts.
- An agent may make or change one only when the person asked in that chat, in
  their own words. `createBot` and `updateBot` refuse in a turn the person did
  not type (a routine, a wake, a webhook, another scout's ask). At most 25
  scouts a day are made by scouts.
- No agent can delete a scout. `daex scouts delete` asks the brain, which
  allows `bots.deleteBot` only for the DAEX desktop app on this computer, and
  prints that only the person can delete one.
- `daex scouts create|rename|look|project|brain|home|mute|send` work from the
  person's own terminal. A `send` (or any other change to its chat) to a scout
  that lives on another computer or on DAEX Cloud is refused before anything
  is sent: that home hears this computer's brain, and nothing proves a
  terminal is the person's rather than an agent's, so a terminal elsewhere can
  only ask or read it. Send from the DAEX app, run the command on the scout's
  home, or use `daex scouts ask`. A terminal inside a chat is clamped to the agent role
  and refused with a sentence pointing at the scout's own tools. An app on
  DAEX MCP may only list, show, read the status of and ask scouts, at any
  access level.

## Changing a scout's model

In a scout's settings, **General** opens on **Model**, with the look below it. The
settings page, `updateBot` and `daex scouts model` do the same three writes
(`daex scouts brain` is the older name and still works): the `brain` row, the identity's `modelPreferences` (`updateIdentity`)
and the live chat (`chat.updateSession`). The model is checked against the
home's own model list first, and a model the scout can't run on where it runs
(`botBrainRefusal`) is refused with nothing changed.

- **Applied now:** when the chat update lands, the new model runs from the
  scout's next turn. A turn already running finishes on the old one.
- **Saved, applied later:** when the home refuses the live update (another
  machine's brain may only read and ask), only the row is saved. A scout in the
  bots scope picks it up the next time its home makes sure of its chat while
  it is idle (its next message or ask).
- **Before its home exists:** the new-scout sheet (desktop and iPhone) offers
  the same picker for every home: one of the person's computers lists that
  computer's models (its machine pin), DAEX Cloud lists the account server's
  `GET /cloud/models`, which needs no computer. The pick is the `brain` row,
  written with the scout's other rows. A DAEX Cloud home that rests or is not
  made yet keeps the picker in the scout's settings, General › Model, too (row only, nothing woken),
  and `daex scouts model` saves the row when the home doesn't answer, checked
  against this build's models. The computer's bots scope starts the scout's
  chat on `bot.brain` (`botScope.ts` `host`) and applies a newer row on a
  registry change (`syncBrain`), so the first turn runs on the pick.
- **Gap:** a project's CTO reads its model from the identity's
  `modelPreferences` only, not the `brain` row. A model change made away from
  its home saves the row but leaves the CTO on its old model until it is
  changed on the home itself.

## Gotchas

- **One kind of scout.** A project is only a note (the default repository for
  "start a lane"); a scout with no project is the same thing.
- **A DAEX Cloud scout never looks asleep or offline.** Only a scout on one of
  the person's own computers may show "machine offline".
- **Mute silences sound, push and the unread badge.** It never hides "needs
  you".
- **No colour on screen.** The record keeps `look.color`; screens and the CLI
  ignore it.
- **Status reaches screens through rows.** The home brain writes
  `bots.status.<id>` on change; desktop hears `{ kind: "registry" }` from this
  computer's brain and reads the list again. No poll.
- **New fields go in account rows,** never in `.ade/cto/preferences.json`:
  that file is rewritten from the keys a build knows (see
  [CTO](../cto/README.md#where-the-identity-is-stored)).
