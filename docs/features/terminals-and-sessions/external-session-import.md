# External Session Import

Coding CLIs run outside DAEX keep their own sessions. Import lets the user
browse them from Work and continue one inside DAEX. Twelve providers: Claude
Code, Codex, Cursor `cursor-agent`, Factory Droid, OpenCode, Pi, Muse Code,
and the CLI stores of Qwen Code, Kimi Code, Grok, GitHub Copilot CLI and
Antigravity's `agy`. (Devin has no import.)

Every import picks a **surface** (DAEX chat or tracked CLI terminal) and a
**mode**: Continue uses the original provider session (do not keep it open
elsewhere); Copy starts a new session from the history and leaves the original.
One policy table decides which actions a session gets and in which lanes. Every
provider can open as a DAEX chat copy.

Sessions DAEX creates or imports stay resumable from the provider CLI, because
DAEX records (and for fresh Claude, Qwen, Grok and Copilot launches, chooses)
the provider ids ([Session tracking](#session-tracking)).

## Source file map

Main process (`apps/desktop/src/main/services/externalSessions/`):

| File | Owns |
|---|---|
| `externalSessionsService.ts` | `list`, `importExternalSession`, `getDetail`: discovery, capability stamping, `home` lane, import marking, the policy guard, CLI resume/fork commands, chat import delegation. |
| `discoverers.ts` | The one provider → discoverer table. |
| `discoverClaude.ts`, `discoverCodex.ts`, `discoverCursor.ts`, `discoverDroid.ts`, `discoverOpenCode.ts` + `openCodeStore.ts`, `discoverPi.ts`, `discoverMuse.ts` | Per-provider discovery. |
| `discoverQwen.ts`, `discoverKimi.ts`, `discoverGrok.ts`, `discoverCopilot.ts`, `discoverAntigravity.ts`, `discoverAcpShared.ts` | CLI-store discovery for the ACP-family providers. |
| `discoverRecovery.ts` | Recovery discovery: Claude subagent transcripts, and the one provider → recovery lookup ([Recovery](#recovery)). |
| `sessionIds.ts` | Id validation (strict UUID for Claude/Codex, a bounded token for others; ids are joined into paths). |
| `sessionHome.ts` | Maps a session cwd to its lane (`ExternalSessionHome`); deepest lane root wins. |
| `adeConfigHomes.ts` | DAEX-owned config homes under `<ADE_HOME>/provider-homes/` that hold CLI sessions. |
| `events/` | Provider store → DAEX chat events, with byte-window paging, for preview and import. |
| `externalSessionDetail.ts` | Preview detail and the local file watch. |
| `importedSessionStore.ts` | Durable import log, `<ADE_HOME>/external-sessions/imported.json`, written under `state/syncFileLock.ts` (the cross-process lock the brain's grant and external-chat stores share). |
| `shellAgentSessions.ts` | Which sessions ran inside one ended shell ([Ended shells](#ended-shells)). |
| `liveChatProviderRefs.ts` | Every provider pointer a DAEX chat holds, so a session DAEX runs never lists as importable. |
| `promptCounts.ts` | Prompt counts for sessions larger than the scan windows. |
| `providerSessionHandles.ts`, `claudeLiveSessions.ts` | Which live process holds a session file; Claude's live-session registry. |
| `claudeSessionTransplant.ts` | Non-destructive Claude transcript copy into another cwd. |

Shared and other:

| File | Owns |
|---|---|
| `apps/desktop/src/shared/externalSessionPolicy.ts` | `PROVIDER_IMPORT_RULES`, `effectiveImportRules`, `planImport`, `importRejectionReason`, `importProviderLabel`. iOS port: `WorkExternalSessionAffordances.swift`. |
| `apps/desktop/src/shared/types/externalSessions.ts`, `externalSessionDetail.ts` | DTOs, provider list and labels, base capabilities. |
| `apps/desktop/src/shared/importedTurnBoundaries.ts` | Adds a `done` after each imported turn that did tool work. |
| `apps/desktop/src/shared/cliLaunch.ts` | Resume/fork builders and pre-assigned id helpers. |
| `apps/desktop/src/main/services/chat/externalChatHistoryImport.ts`, `claudeImportRecords.ts`, `agentChatService.ts` (`importExternalChatSession`) | Chat import. |
| `apps/desktop/src/renderer/components/terminals/importSessions/` | The desktop dialog (`ImportSessionBrowser.tsx`, top bar, list, preview, `ImportActionBar.tsx`, `importBrowserModel.ts`, `useExternalSessionDetail.ts`) and the rows on an ended shell (`ShellAgentSessions.tsx`). |
| `apps/ade-cli/src/services/sync/syncRemoteCommandService.ts` | `work.listExternalSessions`, `work.getExternalSessionDetail`, `work.importExternalSession`. |
| `apps/desktop/src/renderer/webclient/adapter/externalSessions.ts` | `window.ade.externalSessions` in DAEX Web, over those commands. |
| `apps/ios/ADE/Views/Work/WorkImportSession*.swift`, `WorkImportActionBar.swift`, `apps/ios/ADE/Models/RemoteModels.swift` | iOS flow and models. |

## Discovery

`list` runs one discoverer per provider (each failure caught), filters to the
project unless `scope: "all"`, and returns rows newest first. A session a live
tracked DAEX PTY owns is not listed. When the list of one provider is empty after
the filters and one of its files could not be read, the scan fails: the wanted
session can be in that file. The clients ask for one provider at a time, so they
get an error and not an empty list. The desktop dialog tries one more time, then
names the provider.

A scan runs on the brain's thread, so it stays short:

- A file is read once, 64 KB from each end, and more only when a needed field is missing. The result is cached by path, size and modified time (and those of the small files beside it). A file that cannot be read is not cached; the next scan tries it again.
- Filters run before the row limit, so rejected rows never push out real ones. A row with no preview and no known prompt count can still prove empty, so it takes no place in the limit.
- Loops give the thread back every ~8 ms. Each provider logs `external_sessions.scan` with its time and longest block.
- `promptCounts.ts` counts prompts in files larger than those windows, for up to 500 ms a scan; the next scan continues from the cache. A file that takes longer than 500 ms by itself keeps no count until it changes.
- Another tool's SQLite store opens through `readOnlyDatabaseTarget` (`projects/readOnlySqlite.ts`), so a read leaves no `-wal` or `-shm` files beside it. A store that already has a `-shm` file opens normally: the tool can have it open, and an `immutable` read misses what the tool writes next.
- One process listing gives every process tree. Do not start a command per process.

Not offered: Codex threads whose rollout file is gone, OpenCode sessions a DAEX
chat owns (`metadata.adeSurface = "chat"`), sessions with no prompt, and the
one-shot runs DAEX makes for itself (chat titles, status lines, probes). Those
runs are known by their folder (`shared/helperRunFolders.ts`) or by the opening
words of their prompt (`shared/helperPrompts.ts`); a new helper takes its folder
name and opening from those lists. An
OpenCode store can hold 1.x and 2.x sessions together; both are read, and the
newer copy of a session wins.

- `title` is a provider-persisted title or `null`, never the first message. `preview` is the opening prompt after DAEX guidance and transport wrappers are removed. `messages` is an optional sample (≤ 8, ≤ 320 chars each).
- **Keep `messages` optional and nullable.** iOS drops a whole summary on a failed decode. Add optional keys; never re-type one.
- The markup-density gate applies to previews only, never to `cleanExternalSessionUserText` (which feeds imports) or counts.
- The service stamps `alreadyImported` / `importedSessionRef`, `possiblyActive` (Claude's live registry with a live pid, else a file changed in the last two minutes), `home` and `sizeBytes`.

### Codex thread store

Codex threads come from `CODEX_HOME/state_5.sqlite` (read-only), not the
rollout tree, because only the database knows spawn edges. Non-archived,
non-child threads are listed; line 1 of the rollout gives `originator` (DAEX's
own sessions excluded) and `forked_from_id`. A parent with no activity after a
fork hides behind it. Classification fails open (unknown `source` strings are
listed and logged). An unusable database falls back to the rollout scan.

### Where Claude sessions live

DAEX does not run CLIs on the provider default: an account gets
`CLAUDE_CONFIG_DIR=<ADE_HOME>/provider-homes/claude/<instance>`, and presets,
keys and `--via` routes get their own homes. Discovery scans every home and a
record keeps its `configHome`; import resumes under that home and records the
account in `resumeMetadata.launch`. With several Claude or Codex accounts, the
action bar offers an account picker; another account copies the session into
that home first (source kept). A removed account id is refused.

### Where the other CLIs' sessions live

Presets and routes can also move four CLIs into a DAEX home
(`adeHarnessConfigHomes`):

| Provider | Variable DAEX sets | Sessions inside |
|---|---|---|
| Droid | `FACTORY_HOME_OVERRIDE` (a HOME; Droid adds `.factory`) | `<home>/.factory/sessions/<escaped cwd>/` |
| Grok | `GROK_HOME` | `<home>/sessions/<percent-encoded cwd>/<id>/` |
| Kimi | `KIMI_CODE_HOME` | `<home>/sessions/wd_<slug>_<hash>/<id>/` |
| Pi | `PI_CODING_AGENT_DIR` | per Pi's rules (`piSessionRootForEnvironment`) |

Homes: `preset/<id>`, `route/r<hash>` (listed only when the CLI's own files are
there), `credential/droid/<id>`. DAEX never scans `<provider>/default` or walks
`provider-homes` whole. Import puts the home's variable and the preset env in
the terminal; a gone preset or route logs a warning and still resumes in the
home. These homes offer CLI continue and chat copy, not chat continue
(`importToChat: false`).

### Sessions with pinned API connections

For a Claude or Codex route home, `routePresetIdForHome` recovers the
connection from tracked launch records, including archived sessions. A
missing or inconsistent direct route cannot fall back to the user’s login.
Validate it before copying files. Continue in the CLI with the original
key and model, or explicitly choose an account to import as a chat.
A pinned OpenCode CLI keeps its original model and connection in CLI mode.
See [tracked CLI connections](pty-and-sessions.md#tracked-cli-connections).

### Lane attribution

`home.kind` is `lane` (a live lane's worktree or inside it; `atLaneRoot` when
exactly the root), `removed-lane` (under `.ade/worktrees/` with no live lane),
or `outside`. The primary lane contains every lane, so the deepest root wins.

### Import marking

Four sources feed one `provider:id` → ref map (chat refs outrank CLI refs):
the durable import log (machine-local JSON with a short lock, because desktop
and the brain can share one DAEX home), `terminal_sessions` resume metadata,
Claude session pointers, and the chat refs provider (built the same way on
both hosts). Only the log survives deleting the DAEX session and knows a
fork's new provider id.

| State | Fields | Dialog |
|---|---|---|
| In DAEX now | `alreadyImported: true` | "Open in DAEX" replaces the plan. |
| Imported before | `importedBefore: true` | Importable, with a hint. |
| Never imported | both false | Importable. |

A copy leaves the original importable. Collapsing discoverers set
`lineageIds`, and marking matches `id ∪ lineageIds`. Rows whose ids are all
recorded fork targets are dropped.

### Ended shells

A person can run `claude` or `codex` by hand in a DAEX shell. DAEX tracks the
shell, not the session. When the shell has ended, its page shows the saved
output and one row for each session that ran in it, with "Continue as chat".
The request is `external-sessions.list` with `ranInTerminal: true` and the
shell's id as `sessionId`. An older host looks for a provider session with that
id and returns nothing. An agent can ask only about a shell of its own lane.

`shellSessionEvidence` decides, and each row says how in `ranInTerminal`:

- `output`: the shell printed the start of the session's first prompt, or the session id that a CLI prints when it exits. The saved output is compared as letters and digits only, because a full-screen CLI draws its spaces with cursor moves.
- `time`: no text matched, but the session started in the shell's folder while the shell was open. The row says "Started while this shell was open".

The normal Import list still shows these sessions. It hides only a session that
a live DAEX CLI terminal or a DAEX chat owns.

## Import policy

`apps/desktop/src/shared/externalSessionPolicy.ts` is the one source of truth;
the renderer, the host guard and the iOS port all use it.

| Rule | Where the action can run |
|---|---|
| `any` | Any lane. |
| `home` | Only the session's home lane (a session with no live home lane can go anywhere and runs in its original folder). |
| `root` | Only the home lane, and only when the session folder is its worktree root. |
| `none` | Not offered. |

`PROVIDER_IMPORT_RULES`:

| Provider | Chat continue | Chat copy | CLI continue | CLI copy |
|---|---|---|---|---|
| Claude | `root` | `any` | `home` | `any` |
| Codex | `any` | `any` | `any` | `any` |
| Cursor | `none` | `any` | `home` | `none` |
| Droid | `root` | `any` | `home` | `any` |
| OpenCode | `root` | `any` | `home` | `home` |
| Pi | `root` | `any` | `home` | `home` |
| Muse | `root` | `any` | `home` | `none` |
| Qwen | `root` | `any` | `home` | `home` |
| Kimi | `root` | `any` | `home` | `none` |
| Grok | `root` | `any` | `home` | `home` |
| Copilot | `root` | `any` | `home` | `none` |
| Antigravity | `root` | `any` | `home` | `none` |

- **Chat continue**: Claude binds the session, Codex the thread; the others seed the provider pointer. Qwen, Kimi, Grok and Antigravity seed `acpSessionId`, and the first turn opens the CLI's session with ACP `session/resume`. It is `none` for Cursor: the Cursor SDK keeps its agents in its own store, which holds no `cursor-agent` session. To enable a provider, prove with a live run that its chat path opens a CLI-created session, seed its pointer in `importNativeContinueExternalChatSession` (`agentChatService.ts`), and change both policy tables; the importer reads the shared table.
- **Chat copy**: a native fork for Claude and Codex with a same-family model, else a full replay into the chosen model.
- **CLI copy**: Claude `--fork-session` or a transplant, Codex `fork`, Droid/OpenCode/Pi `--fork`, Qwen and Grok `--fork-session`. A Droid or Pi copy starts with the same settings as a resume. With no picked mode, Pi uses the person's own Pi settings.

### Capabilities only narrow the table

The host sends `ExternalSessionCapabilities` per row (`resumeInPlace`,
`resumeInDifferentCwd`, `fork`, `forkIntoDifferentCwd`, `importToChat`).
`effectiveImportRules` narrows, never widens. Chat copy is never narrowed. A
missing source folder disables everything except Claude's copy and Droid's
fork; Droid's fork waits for a `droid --help` probe.

### The plan and the guard

`planImport(summary, { surface, targetLaneId, … })` returns the `ImportPlan`
every client renders as is: `surfaces`, `surface`, `targetLaneId`,
`laneLocked` / `lockReason`, `primary` / `secondary` (with `mode`, `label`,
`needsModel`, `confirmBeforeRun` for a continue on a possibly-active session),
and one `note`. Clients never re-derive `confirmBeforeRun`.

`importExternalSession` finds the summary again and calls
`importRejectionReason`; an import the plan would not offer fails with the
dialog's words.

## Recovery

`recover: true` on `external-sessions.list` and `external-sessions.import`
brings back a session DAEX itself ran when no chat row survives. The normal
list hides those sessions. It covers Claude, Codex and Antigravity, this
project only, and chats only. The dialog, the phone and `getDetail` do not
offer it.

```bash
# What can come back (reads only)
daex actions run external-sessions.list --input-json '{"recover":true,"limit":50}' --text
# The direct subagents of one session
daex actions run external-sessions.list --input-json '{"recover":true,"providers":["claude"],"parentSessionId":"<session-id>"}' --text
# Bring one back. The parent first, then each subagent.
daex actions run external-sessions.import --input-json '{"recover":true,"provider":"claude","sessionId":"<id>","laneId":"<lane-id>","target":"chat","mode":"fork"}' --text
```

What counts as proof, from the provider's own record:

| Provider | DAEX ran it | Parent |
|---|---|---|
| Claude | An SDK-origin transcript. Claude does not record which app ran it (`startedBy: "sdk"`). | The file is in `<slug>/<parent>/subagents` (or a workflow run's folder there), and each record carries the parent's `sessionId`. |
| Codex | The rollout's `originator`. A missing or compressed rollout is left out and logged. | `thread_spawn_edges` or the rollout's `source.subagent.thread_spawn`; two that disagree prove nothing. |
| Antigravity | DAEX's system prompt on the conversation or on an ancestor. | agy's parent fields, else the sender of the opening message. |

A Claude subagent has no session id of its own. Its id here is
`<parent session id>:<agent id>`.

Rules:

- **`fork` never changes the original log.** Claude writes a new file (`session`). A Codex or Antigravity session, and every subagent, comes back as a new conversation with the readable history (`history`). Codex cannot fork an archived thread natively without moving its log first.
- **`resume` goes on in the original.** It unarchives a Codex thread, can repair a Claude transcript, and later turns append to it. `recovery.resume` says whether it is possible.
- **The whole history.** `loadWholeExternalSessionHistory` reads every page of the log into the chat, up to 64 MB of decoded history (newest kept). `recovery.partial` in the result is `missing` when records were left out (at the cap, or one record over 16 MB; a notice in the chat says so), `shortened` when every record is there but a very long message or tool result shows only its start (Antigravity), and null when the history is whole. It comes from the decoded pages: an agy database is mostly not messages, so its file size says nothing. A page that cannot be read stops the import before a chat exists, so a repeat starts clean. The model gets the newest part that fits its context; the chat says how much was dropped.
- **Who may do it.** An agent in a chat is bound to its lane, as in the normal import: it sees only sessions that ran in its own live lane, gets no chat of another lane, links no parent of another lane, and gives the CTO or a scout no child. A removed lane belongs to no lane, so recover its sessions from the user's own terminal or as the CTO. The same holds for `daex chat set-parent` on other chats.
- **One chat for each session.** A chat that holds the session, an archived one or a copy included, is returned with `created: false`. A repeat after a failure is safe. Imports of one provider run one after the other, each with its own checks, because two ids can be one conversation. A chat in Recently deleted is refused with its `daex chat deleted reopen` command.
- **A removed lane.** The recorded folder still counts as this project's, and `home.kind` is `removed-lane`. The caller names the lane that replaced it. Nothing guesses it from the folder name.
- **Subagents.** The parent chat must exist first. The child goes to the lane it ran in or to its parent's lane; when the lane it ran in is gone, any named lane is accepted. `recovery.spawnKind` says how it is linked:
  - **`subagent`**, when the parent is a chat in the child's lane. Work files it under the parent, idle. It is a normal subagent from then on: its next turn, whoever starts it, reports to the parent, and a delete of the parent deletes it too (`keepSubagents: true` on `chat.deleteSession` keeps it). `daex chat demote <child>` stops the reports, and the chat gets a row of its own.
  - **`peer`**, when the parent is an agent terminal or a chat in another lane (Work files neither), or the child runs on a free model. It keeps its own row, never reports, and a delete of the parent keeps it.
- **No report about the past.** The old turns are written before any link exists, and every recovered history ends with a finished turn (`withRecoveredHistoryEnd`). So the import, a link made now or later with `daex chat set-parent`, a restart, and a delete of the child tell the parent nothing. A CTO or scout that gets such a child is marked as told, so its stall check does not wake it.
- **A child on another provider** (`daex new chat`, `chat.setParent`) is a top-level session to its provider: only DAEX's own record had the link. Recover it, then link it with `daex chat set-parent <child> --parent <chat>`: a subagent, or a `peer` with `--no-report`.

### Restore a clipped Antigravity message

From a local project terminal connected to the machine brain over its socket or named pipe, use the original `external-sessions.import` recovery request
(`provider: "antigravity"`, `target: "chat"`, `mode: "fork"`, `recover: true`) and add
`"repairClippedMessages": {"chatSessionId": "<existing DAEX chat id>"}`.
The preview returns `recovery.repair.count` and `recovery.repair.digest`. To apply,
repeat the request with that `digest` inside `repairClippedMessages`.

DAEX requires an idle, unarchived chat with a single plain transcript and a
matching original log. It reproduces the imported text from the same source, lane, role and step, including prompt cleanup. It saves a private `.repair.bak` alongside the transcript, then replaces
the file under its write lock. It preserves event numbers and later turns.
DAEX only extends verified prompts and answers. It preserves visible replay history
and skips subagent reports, reasoning-only notices and steps larger than 1 MiB.
Skipped notices remain visible and do not count as repairs. A damaged original
or an ambiguous match stops the repair before the transcript changes.
It leaves tool output, model context, queued replay and provider logs alone.
It never sends a turn or creates a chat. If the source or target changed, stop
and review the current history before another preview.

## CLI target

1. Validate the id; resolve the target lane cwd and caller lane scope; find the summary; run the guard.
2. Codex resumes in the lane folder; every other provider in the session's own folder. ACP selectors: `qwen --resume <id>`, `kimi -S <id>`, `grok -r <id>`, `copilot --resume=<id>`, `agy --conversation <id>`. A session from a DAEX home resumes with that home.
3. With no override, the resume keeps provider state (no injected plan mode, models or agents).
4. Spawn through `ptyService.create` with `tracked: true`, `resumeMetadata.importedFrom`, and `allowExternalCwd` when the run cwd is not the lane cwd. A future pre-assigned import id must also set `allowNewSessionId: true`.

The import returns the persisted summary; clients install it before
navigating so the first render does not race sync.

## Chat target

`agentChatService.importExternalChatSession` creates a lane chat, stamps
`importedFrom` (`continue` or `fork`), appends history, and binds future turns:

| Path | When | What |
|---|---|---|
| Claude native | Claude, Claude-family model | Continue binds the session; Copy transplants the JSONL under a new id. |
| Codex native | Codex, Codex-family model | Continue binds the thread; Copy calls `thread/fork` (archived again if the import fails). |
| Native continue | Droid, OpenCode, Pi, Muse, Copilot, Qwen, Kimi, Grok, Antigravity, `mode: "resume"` | Seeds the provider pointer; refused unless the folder is the lane root and the model is same-family. OpenCode continues only sessions in DAEX's managed store. |
| Replay copy | Everything else | Writes the history and stages a replay for the chosen model's first turn. |

A chat keeps the session's model, thinking level and permission mode
(`importedLaunchSettings`). A continued ACP session can name a model that DAEX's
list misses: `resolveContinuedSessionModel` reads the provider's list again, and
with no list at all it uses the recorded name. An agent's import keeps no more access than the agent has:
the runtime sends `permissionCeiling` (a value from the caller is replaced), and
the chat or CLI is lowered to it. The chat also gets the `agentLaunched` mark, so
a cloud computer does not raise its access later.

Droid opens a saved session in the mode that the session saved, and the mode in
`--settings` does not change that. `maxAutonomyLevel` in `--settings` does, so an
agent's Droid launch carries it. Droid saves the lower level only after it opens
the session, so the terminal keeps it as `launch.droidPermissionCeiling` and each
later start sends it. A new mode picked in DAEX moves it (`droidCeilingAfterPick`).
It has no plan level: an agent with plan-only
access cannot open a Droid session in a terminal, and imports it as a chat.

History: Claude and Codex through `externalChatHistoryImport.ts` (last 32 MB,
newest 2,000 events, provenance notices); others through
`loadExternalSessionEvents` (`purpose: "import"`).

**Keep the Claude transplant import in `agentChatService.ts` static.** A
dynamic `import()` is not bundled into the brain's `cli.cjs`, and the packaged
brain then fails with a missing module.

## Conversation events

`events/index.ts` turns a provider store into DAEX chat events, so the
preview shows exactly what an import writes. Preview pages are 200 events
(phone 120) from a growing 2–16 MB window; import is one read of up to 32 MB
and 2,000 events. Paging cursors name absolute byte windows, so appends never
shift older pages.

What the CLI itself wrote in the "user" role is not a prompt:

- A compaction is a divider with its summary, never a message.
- A subagent's report and a background notification are notices.
- An interrupt marker ends the turn as interrupted.
- Injected context (`<system-reminder>` and the provider's own tags) is removed.
- An attachment is named ("[Image attachment: screen.png]").
- Turns that the person rewound or left by a branch are dropped (`dropLeftBranches`). A preview page starts at the byte cursor, so the cursor also carries the branch's record id, and an older page drops the same turns. A read that starts in the middle of the file also drops a left branch whose start is above it. A compaction mark has no parent record, so such a read keeps the turns that follow one.

| Provider | Source |
|---|---|
| Claude, Droid | The session JSONL (shared converter). |
| Codex | The rollout JSONL (current, legacy and bare layouts; `.jsonl.zst` is inflated first, up to 512 MB). |
| Cursor | `agent-transcripts/<id>/<id>.jsonl`, else `store.db` (`loadCursorStorePage`). |
| OpenCode | The owning SQLite store, read-only (v1 and v2 schemas). |
| Pi | The session JSONL. |
| Muse | `sessions/YYYY/MM/DD/<id>/session.jsonl`. |
| Qwen | `chats/<id>.jsonl` (tool shapes unverified). |
| Grok | `chat_history.jsonl`; `updates.jsonl` when the session was compacted, because a compaction rewrites the first file. |
| Copilot | `events.jsonl` (subagent and autopilot rows dropped). |
| Antigravity | `conversations/<id>.db` (`loadAntigravityStorePage`). |
| Kimi | `agents/main/wire.jsonl`. |

Every caller reads detail through `externalSessionsService.getDetail`. An
ill-formed id returns an empty detail. `watchDetail` is local IPC only, so live
preview updates work only for sessions on this computer.

## Desktop dialog and routing

`ImportSessionBrowser.tsx` is a split view: list left, preview and action bar
right. It opens on the computer and lane the prompt box is set to (all lanes
when the prompt box makes a new lane, or when that lane has no sessions). The
target lane is the session's home lane when that computer has it,
else the dialog's lane, captured once at open; a Work lane change does not
move it. The action bar renders the plan and nothing else; a `confirmBeforeRun`
action needs a second click ("Continue anyway").

The scan asks each provider separately. A provider that fails gets one more try
after 2.5 s. If it fails again, the dialog names it above the list with "Scan
again", because the list is then not complete. The dialog says that a computer
has no sessions only when every provider answered. The phone does the same.

`window.ade.externalSessions.list/import/getDetail` go to the bound runtime's
`external-sessions` action domain; desktop IPC is only the unbound fallback.
Both hosts (`main.ts`, `apps/ade-cli/src/bootstrap.ts`) build the service.
Non-CTO `run_ade_action` callers are lane-scoped.

Mobile uses the three `work.*` sync commands (`viewerAllowed`; import is
`queueable`). The phone never reads provider files; it sends no model or
permission override. Its list opens on the prompt box's computer and lane too,
and an ended shell shows the same rows.

DAEX Web shows the desktop dialog and ended-shell rows for each connected
computer. `webclient/adapter/externalSessions.ts` sends the same three commands
to the computer that the dialog reads, and a failed read rejects: it never
answers with an empty list. A preview has no live updates there. With no
connected computer, the Import button is off and says so.

## Provider gotchas

### Claude

- Every Claude path must respect `CLAUDE_CONFIG_DIR`. Resume is cwd-scoped.
- Only `<projectSlug>/<uuid>.jsonl` is a session; `subagents/**` and `agent-*.jsonl` are not.
- The permission mode is the newest one on a `user` or `permission-mode` record. An import searches back through the file for it; the list reads only its windows.
- SDK-origin transcripts (DAEX chats) are excluded by the entrypoints the session starts with, never by any single `sdk` row. The head read grows from the start of the file until the first entrypoints settle it: 20 of them, or 3 or more that all agree. A pasted image can push the first one megabytes down.
- Discovery collapses pure continuation chains (one file a prefix of another) to the leaf. The chain key is the first record uuid, never message text (DAEX injects the same preamble everywhere). Diverging files are real forks and both stay.

### Codex

- Only interactive CLI rollouts import. Previews prefer `event_msg` `user_message` rows.
- File-change items use tagged shapes; keep `externalChatHistoryImport.ts` aligned with the current app-server contract.

### Cursor

- One conversation can have up to four artifacts (`chats/<md5(cwd)>/<id>/store.db`, a second bucket after a resume from another cwd, `agent-transcripts`, an `empty-window` copy). Discovery groups by id and keeps the fullest; size, not recency, decides.
- `store.db` is content-addressed; order comes from the root blob (`openCursorStoreConversation`).
- `agent-<uuid>` (SDK runs) and the all-zero uuid are never sessions. No fork; resume always names the chat id, never `--continue`.
- Edit mode must not map to `--mode ask` (read-only).

### Droid

- `<factoryConfigHome>/sessions/<escaped-cwd>/*.jsonl`; the first row must be `session_start`. One id can appear under several cwds; the fullest copy wins.
- A `--via` route cannot run Droid (Factory rejects the route key), so a route-home Droid session lists but its resume fails.

### OpenCode

- `openCodeStore.ts` reads stores read-only; never `opencode session list` (stdout is cut at 64 KiB) and never a 2.0 server on the user's store (it migrates v1 in place).
- DAEX's own background-task titles are dropped. A user-store session is offered only as a chat copy.

### Pi

- Discovery drops sessions owned by a DAEX chat (`.ade-owner` owner `sdk`) or opening with the `## DAEX` (older: `## ADE`) guidance block. The tracked-terminal lookup uses `defaultHomeOnly`.

### Muse

- `$XDG_DATA_HOME/muse/sessions/YYYY/MM/DD/<id>/session.jsonl` (UUIDv7 ids); `subagent/` children are not sessions. DAEX's MSP chats mark `client_info_name: "ade"`. Only a captured id resumes, never `muse resume --last`.

### CLI stores (Qwen, Kimi, Grok, Copilot, Antigravity)

Each discoverer reads the CLI's store directly and leaves out DAEX-launched,
subagent and prompt-less sessions. Reads are defensive (a bad shape gives a
thinner row, never a throw) and stop once enough rows survive.

| Provider | Store | DAEX-launched test |
|---|---|---|
| Qwen | `<QWEN_RUNTIME_DIR or QWEN_HOME or ~/.qwen>/projects/<cwd>/chats/<id>.jsonl` | `## DAEX` (older: `## ADE`) first prompt |
| Kimi | `KIMI_CODE_HOME` (`~/.kimi-code`) `sessions/wd_<slug>_<hash12>/<id>/` | `## DAEX` (older: `## ADE`) first prompt; archived, deleted and child sessions dropped |
| Grok | `$GROK_HOME/sessions/<encoded cwd>/<id>/` | `session_kind` `subagent` or `headless`, or an `## DAEX` (older: `## ADE`) first prompt |
| Copilot | `$COPILOT_HOME/session-state/<uuid>/` | `client_name` starting with `ade` (older SDK chats: DAEX's prompt in the first system message) |
| Antigravity | `~/.gemini/antigravity-cli/conversations/<id>.db` | ACP system prompt opening with `## DAEX` (older: `## ADE`); subagent conversations dropped |

DAEX puts that block after the person's text and a `---` rule, or first in older
chats (`isAdeChatOpeningPrompt`).

Copilot discovery reads files, not the SDK's `listSessions()` (which needs a
running runtime and lacks the fields).

## Session tracking

**Pre-assigned ids.** A fresh tracked launch gets a new UUID
(`preassignedSessionIdArgs`): Claude `--session-id`, Qwen `--session-id`, Grok
`-s`, Copilot `--session-id=`. Never on a launch that continues a session,
except a Claude fork (`--fork-session` allows it). The resume parser
(`terminalSessionSignals.ts`) prefers a pre-assigned id over a resume selector.

**Kimi** has no such flag: `ptyService` adopts the session born in the launch
window under `wd_<slug>_<sha256(cwd)[:12]>` whose recorded `workDir` matches
and that no other terminal adopted. If ownership cannot be proved, nothing is
captured: a wrong resume is worse than none.

**Cursor, Pi and Muse** resume only by a captured id; "most recent" can be
another terminal's.

**After `/clear`.** The CLI goes on under a new session id (Codex: `/new` too;
an in-app `/resume` or fork the same), and the stored id follows it, so a
restart reopens the conversation the person was last in.

- **Claude and Codex** (`pty/turnSignals/cliConversation.ts`): from the hooks
  DAEX already adds, once the new conversation holds a message: Claude's
  `UserPromptSubmit`, Codex's `Stop`. So a Codex terminal moves when the first
  turn after `/new` ends. Never followed: a report with an `agent_id` (a
  subagent; its `session_id` is the parent's), a Claude background session
  (`CLAUDE_JOB_DIR`), a Codex side chat (`thread_source` in its rollout), and a
  report older than the last one taken.
- **Droid** (`droidSessionAfterClears`): no hook, so its session files are read
  when the terminal ends, resumes or is handed off. A `/clear` fork names its `parent` and has
  `forkedAtMessageId: null`. Any doubt keeps the stored id.
- The other CLIs keep the id they started with.
- **Claude's own wakes** (`chat/claudeCliScheduledWork.ts`) stay with the
  conversation that made them: DAEX does not send one while the terminal is in
  another conversation, and an expired job in an old one is not armed again.

**Handle ownership.** `inspectLiveProviderSessions` finds which process holds
each session file. The holder is usually a PTY descendant, so handles carry
`trackedRootPid` and `handleIsOwnedByTrackedPty` decides; never compare
`handle.pid` with PTY pids. ACP store layouts use fixed file names, so the id
is a path segment (`sessionIdFromLayout`); OpenCode ids are `ses_<id>`
segments.

## Known limits

- No feature flag gates import.
- Keep the DTOs, `externalSessionPolicy.ts`, its Swift port, iOS models and sync payloads in lockstep; a one-sided change hides buttons or offers actions the guard refuses.
- Without `work.getExternalSessionDetail` on the host, the phone preview falls back to sampled messages.
- The Kimi PTY watcher is unverified against a real session.
- A session larger than 256 MB or slow to read, a compressed Codex session and a long Kimi or Qwen session can list without a prompt count.
