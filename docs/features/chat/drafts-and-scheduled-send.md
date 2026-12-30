# Drafts and scheduled send

A **draft** is unsent composer text (and images) that every desktop and phone
on the project can read. A **scheduled send** is a draft with a fire time and a
target, delivered later as a real user turn by the machine that owns the target.
Both live in one synced table, `prompt_stashes`.

> **Unsent personal New Chat and Browser dock drafts** live in client-local
> renderer `localStorage` (not `prompt_stashes`) and are isolated by account
> owner across sign-out, account switching, and cold start; see
> [Personal chats](../personal-chats/README.md#client-routing). Saved Work
> drafts in `prompt_stashes` and host storage are unaffected.

## Source file map

| Path | Role |
|---|---|
| `apps/desktop/src/main/services/chat/draftService.ts` | The store handles draft reads and writes, `claimDraft` (read and delete), `claimScheduledDraft` (`scheduled` → `sending`), retention, validation, hybrid `createdAt` and `createDraftClaimRecovery`. |
| `apps/desktop/src/main/services/chat/draftDelivery.ts` | `deliverDraft`: one attempt; returns `sent` / `blocked` / `missed` / `retry` / `skipped`. |
| `apps/desktop/src/main/services/chat/draftScheduler.ts` | `createDraftScheduler`: stateless loop over due rows. |
| `apps/desktop/src/main/services/chat/agentChatService.ts` | Builds `draftDeliveryDeps` (target check, `sendToChat`, `createChatAndSend`, image check), starts the scheduler, exports `sendDraftNow` / `refreshDraftScheduler`. |
| `apps/desktop/src/shared/types/chat.ts` | `DraftEntry`, `DraftStatus`, `DraftDeliveryPolicy`, args types, caps (`MAX_DRAFTS`, `MAX_SCHEDULED_DRAFTS`, `MAX_DRAFT_ATTACHMENTS`, `MAX_DRAFT_SCHEDULE_LEAD_MS`, `MAX_DRAFT_GRACE_SECONDS`). |
| `apps/desktop/src/main/services/state/kvDb.ts` | `prompt_stashes` CRR schema and the added scheduled-send columns. |
| `apps/desktop/src/main/services/adeActions/registry.ts` | `chat.listDrafts` / `getDraft` / `createDraft` / `createDraftWithImages` / `updateDraft` / `deleteDraft` / `claimDraft` / `sendDraftNow`. Writes call `refreshDraftScheduler`. |
| `apps/desktop/src/main/services/adeActions/actionPolicy.ts` | Agent access (below). |
| `apps/desktop/src/renderer/components/chat/ComposerDrafts.tsx`, `DraftSchedulePopover.tsx` | Desktop Drafts control and schedule form. |
| `apps/desktop/src/renderer/components/chat/DraftListRow.tsx`, `DraftDetailPanel.tsx`, `DraftImage.tsx`, `draftsFormat.ts` | List row, detail panel, lazy image thumbnail, grouping and search helpers. |
| `apps/desktop/src/renderer/browserMockDrafts.ts` | Made-up drafts for the web preview: `?mockDrafts` (`=empty`, `=many`, `=one`), `mockDraftsSlow`, `mockDraftsListError`, `mockDraftsSaveError`, `mockDraftsEditError`, `mockDraftsEditConflict` (the first save of an edit finds a newer version), `mockDraftsRemote=<seconds>`, `mockDraftsAccountSwitch=<seconds>`. |
| `apps/desktop/src/preload/preload.ts` (`agentChat.drafts.*`) | Renderer IPC, pinned to the runtime that owns the draft. |
| `apps/ios/ADE/Views/Work/WorkDrafts.swift`, `WorkDraftScheduleSheet.swift` | iOS list and schedule sheet. |
| `apps/ade-cli/src/cli.ts` | `daex drafts` (also `ade drafts`). |

## Model

- `kind`: `draft` (nothing armed) or `scheduled`.
- `status`: `draft`, `scheduled` (armed), `sending` (claimed, in flight),
  `sent`, `missed` (late and the
  policy refused), `blocked` (needs the user: target gone, plain shell, images
  on a CLI target), `cancelled`.
- **Target is explicit.** `targetKind: "existing"` + `targetSessionId`, or
  `targetKind: "new"` + `targetLaneId` (a new-chat schedule also needs a
  provider and model). Optional `targetMachineKey`.
- **If-late policy**, chosen when armed: `wait` (default), `strict` (on time or
  `missed`), `grace` (`graceSeconds`, max 24 h).
- The composer config (`provider`, `modelId`, `model`, `permissionMode`,
  `thinking`) is captured at arm time. `scheduledBy` / `scheduledBySessionId`
  are provenance only.
- Attachments are images only (max 10): a local path on the machine that made
  it, or a portable `image-url`. Reads report `attachmentCount` and
  `attachmentsAvailable`.
- `author_json` (`AdeMessageAuthor`) is set only for a lane-share guest's draft:
  plain text for an existing chat, no schedule, no images; the owner sends it.
  See [lane sharing](../lanes/lane-sharing.md#message-author).

## Retention

Count-based: newest 20 plain drafts (`MAX_DRAFTS`) and newest 50 finished sends
(`MAX_SCHEDULED_DRAFTS`). Scheduled rows with status `scheduled`, `sending` or
`blocked` stay out of the finished count. During **Send now**, the same
runtime also skips deleting the active row without evicting another in its
place. The next cleanup checks it again.
The prune is a `DELETE … WHERE id IN (SELECT … LIMIT -1 OFFSET N)`, safe
on a partly converged replica. `createdAt` is a hybrid stamp (wall clock, or
1 ms past the newest row seen), so a local draft stays on top despite clock
skew. Live drafts protect their images from the temp-attachment sweep
(`listDraftAttachmentPaths`).

## Claim-first restore

Restoring a draft into a composer is `claimDraft`: read and delete in one
SQLite connection; only the caller whose delete removed the row fills a
composer. This stops the sequential two-machine case. Two simultaneous clicks
on two machines are settled by CRR convergence afterwards.

If the computer deletes a draft but the reply never arrives, desktop and
Web keep the last version shown in that chat, including its image references.
Look under **Unsaved edits**. If the request never reached the computer, the
original may still be saved. You can copy the text while offline. **Check
Drafts** reads the list without repeating the claim. Once the computer confirms
the original is gone, you can save a new copy. This copy may lack edits made
elsewhere since the last list read.

If the composer changes during Open, the desktop and web clients try to
put the claimed draft back once, without scheduling it. If the host cannot
confirm the text and images, the pane keeps the text and image references
in **Unsaved edits** for the original chat. You can return to that computer
and copy the text even if its draft list fails to load. Check the list before
saving a new copy in case the reply was lost. This recovery lasts only in memory
and still needs the image files to be available on the original host.

## Concurrent edits and sends

The desktop and web clients pass the draft's observed `expectedStatus` and
`expectedUpdatedAt` to `chat.updateDraft` and `chat.sendDraftNow`. The version
is `updatedAt`, falling back to `createdAt`. A changed version or status
stops the operation. Sending or scheduling a `sent` row again requires both
its current version and an explicit `expectedStatus` of `sent`. Older hosts
can ignore these checks.

**Send now** advances the version before dispatch. An armed send takes the
same `sending` claim as the scheduler. Other rows keep their previous status
until delivery finishes, so a restart cannot turn them into scheduled sends.
A lock in the runtime protects the row against competing sends, edits, opens
and deletes. Separate machines can still act on the same version before sync.

## Delivery

`deliverDraft` checks in this order:

1. **Moved away:** an existing-chat target that continues on another machine
   holds (`retry`, `moveAwayHeldAt`). The strict/grace deadline shifts once by
   the time held.
2. **Lateness** (`strict` / expired `grace` → `missed`), before images, so a
   missing image cannot hold a strict send open forever.
3. **Images:** any image unreadable here holds the send (`retry`, "Waiting for
   this send's images to reach this machine"). Images are not replicated; a
   machine without the bytes refuses to send rather than drop them.
4. **Target:**
   - New chat: started through the launch service in `background` mode.
   - Existing chat: missing → `blocked` ("The chat this send was aimed at is
     gone…"); otherwise `messageSession` with `kind: "auto"`.
   - Tracked agent CLI row: the text is typed at its prompt
     (`deliverWakeToSession`); mid-turn → retry; images or a plain shell →
     `blocked`.

`DraftDeliveryUnsupportedError` leads to `blocked`. The automatic scheduler
retries transport failures. A `skipped` result means another pass owns the
row. **Send now** overrides the clock and preserves the existing schedule
on a temporary hold before dispatch. If the runtime cannot tell whether a
manual send reached the chat, it marks the row `blocked`. Check the chat
before trying again.

Even a temporary hold advances the draft version. After **Send now** the
panel reloads the list so reopening the draft uses the current version.
If you edited the text, the panel keeps your edit and its original version.

## Scheduler

`createDraftScheduler` reads due rows on each tick. It wakes at
the soonest fire time, sweeps every 5 min (rows synced from another machine),
retries after 60 s, and delivers overdue rows on start. Immediately before
dispatch, it checks that the listed version is still due and changes
`scheduled` to `sending` atomically. An edit while another message goes out
leaves the new version for a later pass.

At startup, `createDraftClaimRecovery` records the IDs and versions of
unfinished scheduled sends. The scheduler checks them again once their
claims are over ten minutes old, even if the runtime restarted sooner.
It returns a row to the queue only if the same claim is still present and
this runtime can deliver it. A later send of the same row has a different
version and stays untouched.

**Machine targeting is literal.** A row naming a machine fires only there
(keys compared trimmed and lower-cased); a row naming none fires on whichever
runtime is up. The person picks a time on the clock of the computer or phone in
front of them, and the row holds that moment as an absolute timestamp, so
another time zone on the sending machine changes nothing. When another computer
sends it, the form names that computer (the lane's machine, never the project).

## Storage

The table keeps the name `prompt_stashes`: cr-sqlite cannot rename a CRR, and
every peer holds it. Scheduled-send columns are nullable and added in place
(`crsql_begin_alter`), so older peers' rows stay valid.

## Agent access

Session-bound agents may list, create, update and delete drafts (an agent may
arm sends for the user). Consequences: agents can read unsent drafts, and an
agent-armed send looks like a user-armed one. `armUpdateResume` stays CTO-only.

## CLI

`daex drafts list|create|schedule|update|show|now|delete` over the `chat.*Draft`
actions; there is no `daex sends`. A schedule needs `--target <session>` or
`--new-chat --lane <lane> --provider … --model …`; `--in 90m` or `--at <iso>`
(offset or `Z` required); `--if-late`, `--grace`, `--machine`, `--permission`,
`--thinking`. See `daex drafts --help`.

Each `daex drafts now <id>` invocation reads the current version first.
Running it again after a lost reply can resend an already delivered message.
Check the target chat before repeating the command.

## Desktop and web

- The bookmark saves the composer (or opens the list when the composer is
  empty). The count beside it always opens the list.
- If the host might have scheduled the message but its reply was lost, the
  composer keeps the text and images and warns you to check Drafts before
  scheduling again. DAEX refreshes the list on the same computer and never
  retries the save automatically.
- The list groups rows as Needs you, Scheduled sends, Unsent drafts, and Sent
  and cancelled. Filters and (from 7 rows) a search narrow it.
- **Open** puts a draft into the composer with one click. It never replaces
  composer text or images, and it never sends. An armed scheduled send has no
  Open; Duplicate gives an editable copy.
- A thumbnail reads an image only when the row is on screen and the image is
  on this machine. Images on another machine show a plain tile. A failed
  read can retry when the list refreshes. Saving on a remote computer uses
  the staged image even if the original local file has since changed.
- An edit in the detail panel stays until Save. Duplicate, Schedule, Send now
  and Open wait for Save, and they say why. Duplicate and Schedule also refuse
  a draft whose images are on another computer.
- Unsaved edits stay in memory in the current window. If a disconnect takes
  you back to Home, reconnect and reopen the same project and chat to find
  your edits in Drafts. This includes a draft the host could not put back
  after Open. Each chat or scope holds its own edit per machine, project and
  draft. Switching accounts clears remote edits. Local Work edits stay with
  this computer's project. Reloading or closing the window clears unsaved
  edits. DAEX never writes them to disk.
- A save from one chat changes only that chat's edit. The edit of another
  chat keeps the version it started from, so it shows the conflict later.
- If a draft comes back under a new id (an Open that the composer refused),
  every edit of it on that machine moves to the new id. An edit of an older
  version keeps its conflict.
- Save reads the list first. If the row changed on another device, nothing is
  saved. The panel shows **Their version**. **Save as new draft** keeps both
  versions as separate drafts and leaves any original schedule alone.
  **Replace with mine** saves over exactly the version shown. Pressing the
  save shortcut again focuses the comparison. A refused save reads the list once, so the
  conflict shows on the first failure. If the row is gone, its edit stays
  under **Unsaved edits** with **Save as new draft** and **Copy text**. The
  list stays open while it holds unsaved text.
- **Save as new draft** clears the old edit only if its text is still the
  text it saved. Text typed during the save follows the copy unless the copy
  already has a separate edit. In that case both edits stay on their own rows.
  If the reply is lost, the list refreshes and asks the person to check for a
  copy before trying again.
- **Send now** closes the panel, except when the person typed during the
  send. Then the panel stays open with that text, and nothing sends again.
- Arrows and Enter navigate and preview when the list has focus. Mod+Enter
  and Mod+Backspace open or delete only with the composer empty and no
  detail open. Any edit of the composer text closes
  the list, and a held key acts once. A held send key in the composer
  sends nothing after its first press, so it cannot send a draft it opened. Escape goes back to the row (focus
  follows), then closes and gives focus back.

## iOS

The composer's ⋯ menu saves a draft (with content) or opens the list (empty);
**Schedule send…** opens the sheet. Filters: All / Scheduled / Needs you.
Opening a plain draft reads its images first and claims it last. An image the
phone cannot read leaves the draft, the composer and the list as they were, with
the reason shown in the list and **Copy text** for a draft with text. Local
images and linked images both use the composer's regular image reader.
The host's `chat.claimDraftGuarded` action refuses to remove a draft edited
during the read. After a failed claim, the phone checks the list again when
connected. If the draft is still there, the phone shows the host's error
and lets you retry without copying the older text.
On older hosts, text-only drafts still open. Drafts with
images stay saved and offer **Copy text** until the host is updated.
If the claim reply is lost, the original composer keeps the preflighted text
in memory until the person copies it, the list confirms that the draft is
still saved, the composer is destroyed or the account changes.
Text typed during the claim is kept below the draft's. If the composer is gone
by then, the phone saves the draft back once. A late mismatch never fills only
the text; the user must explicitly choose **Copy text** if recovery fails.
Saving from the phone waits for every attachment to be ready and keeps the
composer if the host does not confirm all saved image refs.
`daex drafts create --image` reads the local image and passes its bytes to
`chat.createDraftWithImages`. The host stores a copy in the project's managed
attachment directory and removes it if the draft is rejected. The phone can
read that copy even when the original file was outside the project.
When a staged image fits the composer but its data URL exceeds the sync reply
limit, iPhone and Web read the original bytes with `chat.getAttachmentChunk`.
On iPhone an interrupted or incomplete download leaves the saved draft in place.
As before, run the command on the computer holding the image. The CLI
rejects `--image` together with `--machine`. Each image must fit the 10 MB
upload limit and the encoded images must fit in one RPC request.
A scheduled row offers **Resend** and
**Unschedule** when it needs you. A host without `chat.listDrafts` hides drafts;
without `chat.createDraft`, it hides "Schedule send…". See
[iOS companion](../sync-and-multi-device/ios-companion.md).
