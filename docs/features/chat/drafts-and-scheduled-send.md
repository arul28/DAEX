# Drafts and scheduled send

A **draft** is unsent composer text (and images) that every desktop and phone
on the project can read. A **scheduled send** is a draft with a fire time and a
target, delivered later as a real user turn by the machine that owns the target.
Both live in one synced table, `prompt_stashes`.

## Source file map

| Path | Role |
|---|---|
| `apps/desktop/src/main/services/chat/draftService.ts` | The store: list/get/create/update/delete, `claimDraft` (read-then-delete), `claimScheduledDraft` (`scheduled` → `sending`), retention, validation, hybrid `createdAt`, `releaseStaleSendingDrafts`. |
| `apps/desktop/src/main/services/chat/draftDelivery.ts` | `deliverDraft`: one attempt; returns `sent` / `blocked` / `missed` / `retry` / `skipped`. |
| `apps/desktop/src/main/services/chat/draftScheduler.ts` | `createDraftScheduler`: stateless loop over due rows. |
| `apps/desktop/src/main/services/chat/agentChatService.ts` | Builds `draftDeliveryDeps` (target check, `sendToChat`, `createChatAndSend`, image check), starts the scheduler, exports `sendDraftNow` / `refreshDraftScheduler`. |
| `apps/desktop/src/shared/types/chat.ts` | `DraftEntry`, `DraftStatus`, `DraftDeliveryPolicy`, args types, caps (`MAX_DRAFTS`, `MAX_SCHEDULED_DRAFTS`, `MAX_DRAFT_ATTACHMENTS`, `MAX_DRAFT_SCHEDULE_LEAD_MS`, `MAX_DRAFT_GRACE_SECONDS`). |
| `apps/desktop/src/main/services/state/kvDb.ts` | `prompt_stashes` CRR schema and the added scheduled-send columns. |
| `apps/desktop/src/main/services/adeActions/registry.ts` | `chat.listDrafts` / `getDraft` / `createDraft` / `updateDraft` / `deleteDraft` / `claimDraft` / `sendDraftNow`. Writes call `refreshDraftScheduler`. |
| `apps/desktop/src/main/services/adeActions/actionPolicy.ts` | Agent access (below). |
| `apps/desktop/src/renderer/components/chat/ComposerDrafts.tsx`, `DraftSchedulePopover.tsx` | Desktop Drafts control and schedule form. |
| `apps/desktop/src/renderer/components/chat/DraftListRow.tsx`, `DraftDetailPanel.tsx`, `DraftImage.tsx`, `draftsFormat.ts` | List row, detail panel, lazy image thumbnail, grouping and search helpers. |
| `apps/desktop/src/renderer/browserMockDrafts.ts` | Made-up drafts for the web preview: `?mockDrafts` (`=empty`, `=many`, `=one`), `mockDraftsSlow`, `mockDraftsListError`, `mockDraftsSaveError`, `mockDraftsEditError`, `mockDraftsEditConflict` (the first save of an edit finds a newer version), `mockDraftsRemote=<seconds>`, `mockDraftsAccountSwitch=<seconds>`. |
| `apps/desktop/src/preload/preload.ts` (`agentChat.drafts.*`) | Renderer IPC, pinned to the runtime that owns the draft. |
| `apps/ios/ADE/Views/Work/WorkDrafts.swift`, `WorkDraftScheduleSheet.swift` | iOS list and schedule sheet. |
| `apps/ade-cli/src/cli.ts` | `daex drafts` (also `ade drafts`). |

## Model

- `kind`: `draft` (nothing armed) or `scheduled`.
- `status`: `draft`, `scheduled` (armed; also where a transport failure
  returns), `sending` (claimed, in flight), `sent`, `missed` (late and the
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
(`MAX_SCHEDULED_DRAFTS`). `scheduled`, `sending` and `blocked` rows are never
pruned. The prune is a `DELETE … WHERE id IN (SELECT … LIMIT -1 OFFSET N)`, safe
on a partly converged replica. `createdAt` is a hybrid stamp (wall clock, or
1 ms past the newest row seen), so a local draft stays on top despite clock
skew. Live drafts protect their images from the temp-attachment sweep
(`listDraftAttachmentPaths`).

## Claim-first restore

Restoring a draft into a composer is `claimDraft`: read and delete in one
SQLite connection; only the caller whose delete removed the row fills a
composer. This stops the sequential two-machine case. Two simultaneous clicks
on two machines are settled by CRR convergence afterwards.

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

`DraftDeliveryUnsupportedError` → `blocked`. Any other throw is transport →
the row stays `scheduled` and retries. `skipped` means another pass owns it and
is never written back. `chat.sendDraftNow` runs the same path with fire time
now and does not unarm the row first.

## Scheduler

`createDraftScheduler` keeps no state; each tick re-reads due rows. It wakes at
the soonest fire time, sweeps every 5 min (rows synced from another machine),
retries after 60 s, and delivers overdue rows on start. Exactly-once per
runtime: only the runtime whose `scheduled` → `sending` flip matched delivers.
`releaseStaleSendingDrafts` returns rows stuck `sending` for 10 min to the
queue on start.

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

## Desktop and web

- The bookmark saves the composer (or opens the list when the composer is
  empty). The count beside it always opens the list.
- The list groups rows as Needs you, Scheduled sends, Unsent drafts, and Sent
  and cancelled. Filters and (from 7 rows) a search narrow it.
- **Open** puts a draft into the composer with one click. It never replaces
  composer text or images, and it never sends. An armed scheduled send has no
  Open; Duplicate gives an editable copy.
- A thumbnail reads an image only when the row is on screen and the image is
  on this machine. Images on another machine show a plain tile.
- An edit in the detail panel stays until Save. Duplicate, Schedule, Send now
  and Open wait for Save, and they say why. Duplicate and Schedule also refuse
  a draft whose images are on another computer.
- An unsaved edit stays in memory when the person opens another draft, goes
  back, hides the pane or goes to another chat. The memory key is the owner
  (account, chat or scope, machine and project) plus the draft id, so two
  chats can each hold an edit of one draft. An edit shows again only for its
  own chat and account; an account change clears all of them. The memory
  never goes to disk.
- A save from one chat changes only that chat's edit. The edit of another
  chat keeps the version it started from, so it shows the conflict later.
- If a draft comes back under a new id (an Open that the composer refused),
  every edit of it on that machine moves to the new id. An edit of an older
  version keeps its conflict.
- Save reads the list first. If the row changed on another device, nothing is
  saved: the panel shows **Their version**, and **Replace with mine** saves
  over exactly that version. A refused save reads the list once, so the
  conflict shows on the first failure. If the row is gone, its edit stays
  under **Unsaved edits** with **Save as new draft** and **Copy text**. The
  list stays open while it holds unsaved text.
- **Save as new draft** clears the old edit only if its text is still the
  text it saved. Text typed during the save stays as an edit of the copy.
- **Send now** closes the panel, except when the person typed during the
  send. Then the panel stays open with that text, and nothing sends again.
- List keys (arrows, Enter, Mod+Enter, Mod+Backspace) act only when the
  composer is empty and no draft is open. Any edit of the composer text closes
  the list, and a held key acts once. A held send key in the composer
  sends nothing after its first press, so it cannot send a draft it opened. Escape goes back to the row (focus
  follows), then closes and gives focus back.

## iOS

The composer's ⋯ menu saves a draft (with content) or opens the list (empty);
**Schedule send…** opens the sheet. Filters: All / Scheduled / Needs you.
Restoring a plain draft claims it first; a scheduled row offers **Resend** and
**Unschedule** when it needs you. A host without `chat.listDrafts` hides drafts;
without `chat.createDraft`, it hides "Schedule send…". See
[iOS companion](../sync-and-multi-device/ios-companion.md).
