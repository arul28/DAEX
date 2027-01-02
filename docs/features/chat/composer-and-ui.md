# Composer and chat UI

The chat UI lives in `apps/desktop/src/renderer/components/chat/`: a pane
(`AgentChatPane`), a message list (`AgentChatMessageList`), a composer
(`AgentChatComposer`) and side panels. The pane derives everything from the
`AgentChatEventEnvelope` stream plus session metadata. Event and row rules are
in [transcript-and-turns.md](transcript-and-turns.md).

## Source file map

Unqualified files are in `apps/desktop/src/renderer/components/chat/`.

| Path | Role |
|---|---|
| `AgentChatPane.tsx` | Top-level pane: IPC, session state, presentation, launches, panels, draft state (`ade.chat.composerDraft.v1`), unread divider (`ade.chat.lastViewed.v1:<sessionId>`), history-miss handling, view cache (128 MB / 32 MB per chat), active-turn stall recovery (10 s). |
| `ChatRuntimeScope.tsx` | Which machine this chat is on: `useChatRuntimeScope()` (`pin`, `binding`, lane, `isRemote`, `machineName`, `online`, `machineRests`). ESLint bans tab-store reads of `projectBinding` / `lanes` / `project.rootPath` in `components/chat/**`. `chatRunsOnThisComputer(scope)` hides this-computer actions on a foreign chat. |
| `AgentChatComposer.tsx`, `ChatComposerShell.tsx` | The composer: input, attachments, model and permission controls, menus, drafts, pending input, send/stop menus. |
| `AgentChatMessageList.tsx`, `chatCardPrimitives.tsx`, `components/ui/ThinkingIndicator.tsx`, `components/ui/daexActivityGlyph.ts` | Virtualized list, `WorkingIndicator` (DAEX æ-morph activity glyphs across 10 semantic states), `ChatInfoHostContext`. |
| `ChatSurfaceShell.tsx`, `chatComposerOverlayInset.tsx`, `ChatJumpToLatestPill.tsx` | Floating header/body/footer (opaque, no `backdrop-filter`); composer height written to DOM styles, never React state. |
| `useDraftMachineRouting.ts`, `useDraftLaneStart.tsx`, `DraftLaneStartPopover.tsx`, `DevinCloudMenu.tsx`, `draftAttachmentTransfer.ts` | Draft machine selection, per-draft New lane start popover, Devin Cloud compact menu, lane remap on machine switch, attachment transfer between machines. |
| `launch/`, `renderer/state/chatLaunchStore.ts`, `state/useChatLaunchSync.ts`, `renderer/lib/draftLaunchJobs.ts` | New-lane launches (brain-owned) and renderer-owned launch chains. |
| `components/app/ChatLaunchesSlideOut.tsx`, `components/terminals/useChatLaunchCliDriver.ts` | Launches slide-out; CLI launch driver. |
| `CrossMachineHandoffModal.tsx`, `ChatHandoffDialogs.tsx`, `renderer/lib/chatHandoffIntent.ts`, `renderer/lib/handoffLaunchJobs.ts` | Handoff surfaces. |
| `ProviderSignInCard.tsx`, `ProviderSignInSlot.tsx`, `useProviderStatusRefresh.ts`, `renderer/lib/aiDiscoveryCache.ts` | Sign-in card and provider status for the chat's machine. |
| `ComposerDrafts.tsx`, `DraftSchedulePopover.tsx` | Drafts and scheduled send ([drafts doc](drafts-and-scheduled-send.md)). |
| `TurnFailureCard.tsx`, `FreeModelFailureRecovery.tsx`, `UsageLimitChip.tsx`, `usageLimitResumePresentation.ts`, `chatTurnState.ts` | Failed turns, usage limits, turn state. |
| `chatSendStarts.ts`, `useComposerSendStart.ts` | A send this window made that the transcript does not show started yet (a slow machine, a DAEX Cloud computer waking for it): the composer and transcript show it starting until its first turn mark, its own failure, a Stop or its time limit. |
| `chatUnconfirmedSends.ts`, `unsentMessageToast.tsx` | Unconfirmed send tracking (deduped arrival check and exact comment-batch matching) and actionable unsent-message / off-chat toasts (chat/lane/machine chips, plain-English failure reason, `Open chat` across project surfaces, replay masking). |
| `fallbackChain/` (`FallbackChainEditor.tsx`, `FallbackChainMark.tsx`, `fallbackChainPresentation.ts`) | A chat's fallback chain: the editor (session menu, usage-limit chip) and the composer mark ([chain doc](README.md#fallback-chain-per-chat)). |
| `ChatCommandMenu.tsx`, `shared/composerTriggers.ts` | `/`, `@`, `#` menus and trigger detection (iOS mirrors). |
| `shared/chips.ts`, `composerChipDom.ts`, `ChipText.tsx`, `chipStyles.css`, `ChipHoverCard.tsx`, `chipPreviewStore.ts`, `shared/composerClipboard.ts`, `shared/__fixtures__/chipCases.json` | The one chip model, DOM serialization, rendering, hover cards, clipboard, iOS parity fixture. |
| `shared/smartLinks.ts`, `main/services/chat/smartLinkPreviewService.ts` | Smart links and previews (SSRF-checked, cached). |
| `ChatAttachmentTray.tsx`, `chatAttachmentStaging.ts`, `heldChatAttachments.ts`, `deviceHeldSend.ts`, `renderer/lib/attachmentImage.ts`, `shared/attachmentLabels.ts`, `shared/chatAttachmentLimits.ts`, `shared/chatAttachmentStagingFs.ts`, `shared/pastedTextAttachment.ts` | Attachments end to end. |
| `ChatAttachmentPreviewModal.tsx`, `ImageAnnotator.tsx`, `ImageAnnotatorMarks.tsx`, `imageAnnotationEngine.ts`, `imageAnnotationRaster.ts`, `chatAttachmentAnnotationTypes.ts`, `draftAttachmentAnnotation.ts`, `draftAttachmentSources.ts`, `composerPendingAttachmentChip.ts` | Image preview popup and the lazy-loaded annotator: marks and hit-testing (engine), redaction and the flattened PNG (raster), staging the result to the chat's machine, kept originals for **Revert to original**, stable-ID composer chips. |
| `components/shared/ModelPicker/`, `components/shared/PermissionModePicker.tsx`, `components/shared/BlockedAction.tsx` | Model picker, permission pill, blocked-action reasons. |
| `shared/composerMessageActions.ts`, `components/shared/ModelPicker/MessageActionChips.tsx`, `apps/desktop/scripts/generate-ios-message-actions.mjs` | Message actions under the effort levels (Swarm, Workflow, Review, Goal…) and the iPhone's generated copy. |
| `AskQuestionComposer.tsx`, `QuestionReceipts.tsx`, `PendingInputStack.tsx`, `ApprovalText.tsx`, `shared/approvalText.ts`, `shared/pendingInputAnswers.ts`, `pendingInput.ts` | Pending input and visible hidden-Unicode rendering on approval cards. `pendingInput.ts` is the **only** pending-input derivation. |
| `ChatSubagentsPanel.tsx`, `ChatActionsDrawerPanel.tsx`, `chatActionsCloudState.ts`, `ChatSourcesPanel.tsx`, `ChatTaskListCard.tsx`, `shared/chatScheduledWork.ts` | Chat Info, actions drawer (including last-known saved state, paused-on-sleep display, per-child cross-machine liveness, and wake-on-action coordination), sources, task list, schedules. |
| `ChatFileChangesPanel.tsx`, `RewindFilesConfirmDialog.tsx`, `rewindFilesPreview.ts` | File changes and rewind. |
| `ChatTerminalDrawer.tsx`, `ChatCodeBlockRun.tsx`, `ChatGitToolbar.tsx`, `ChatPrPane.tsx`, `ChatPrInlineCreator.tsx` | Terminal drawer, run-code-block, git strip, PR tool. |
| `ChatComputerUsePanel.tsx`, `ChatAppControlPanel.tsx`, `ChatIosSimulatorPanel.tsx`, `ChatBuiltInBrowserPanel.tsx` | Proof drawer and Work tool panels; every call uses the chat's `runtimePin`. |
| `chatSessionRetention.ts`, `chatCompanionUiState.ts`, `chatPromptHistory.ts`, `ChatUserMinimap.tsx` | Retained subscriptions, per-chat pane state, prompt history, minimap. |
| `chatMarkdownBlock.tsx`, `chatMarkdown.tsx`, `chatImageDimensions.ts`, `ChatInlineMedia.tsx`, `MarkdownTable.tsx`, `tableClipboard.ts`, `tablePng.ts`, `threadEntities.tsx`, `AssistantTextBody.tsx`, `textReveal.ts`, `useRevealedText.ts`, `chatWorkspacePaths.tsx`, `ChatRenderBoundary.tsx` | Markdown rendering (including settled `markdown`/`md` fence Code/Preview toggle, depth-1 cap), inline media and remembered image aspect-ratio reservation, hover/focus table copy (GFM Markdown, aligned text, PNG), thread entities, paced reveal, workspace paths, render-error containment. |
| `CodexVoice.tsx`, `voiceCallConnection.ts`, `VoiceCallBar.tsx`, `geminiVoiceTransport.ts`, `VoiceSessionCard.tsx`, `main/services/voice/daexVoiceMainService.ts`, `main/services/chat/codexVoice*.ts`, `main/services/chat/geminiVoice*.ts`, `main/services/chat/voiceLiveTrace.ts`, `shared/codexVoice.ts`, `shared/daexVoiceProtocol.ts` | Live voice conversations (DAEX Voice via Gemini Live 1 and Codex Voice). |
| `VoiceDictationButton.tsx`, `renderer/services/globalVoiceRecorder.ts`, `main/services/transcription/*` | Dictation (local Parakeet model). |
| `chatSurfaceTheme.ts` | `chatAccentForRenderedChat`. |
| `renderer/components/app/cloudAgents/`, `main/services/chat/cloudAgentsService.ts` | Devin Cloud panels and service. |
| `apps/ios/ADE/Views/Work/Work*.swift` | iOS composer, pending-input strip, drafts, chips. |
| `apps/ios/ADE/Views/Work/WorkDraftAttachmentRestore.swift`, `apps/ios/ADE/Views/Work/WorkImageAnnotatorSheet.swift` | iOS ordered draft attachment restore by stable ID; PencilKit markup sheet for draft images. |

## Gotchas

**Machine scope**

- **Everything a prompt box offers is scoped to its machine.** The pane passes
  `activeComposerRuntimeBinding` (the chat's pin, or the draft shelf's machine;
  never `null`) as `modelRuntimePin`, so catalogs, file search, slash commands,
  attachments and launches go there. Cross-machine drafts never rebind the tab.
- Panels (browser, App Control, iOS) fail closed when their local service
  cannot act on the chat's machine.

**Launches**

- **One id.** A chat launch's `launchId` IS the session id, chosen by the
  renderer first. Never mint a second id.
- Launch rows merge into `sessions` for chats not listed yet, are never cached
  in `sessionsCacheByProject`, and never count as running.
- **Narrow subscriptions.** Only the setup card, the chat's sidebar row and the
  slide-out read full launch snapshots; pages use equality-gated selectors.
- **Draft launch jobs live in the root store** (`draftLaunchJobsByScope`),
  because a launch outlives its pane and a project switch tears down the
  project store.
- **Project-switch safety.** The chain captures `launchBinding` and passes it
  as `pin` to every call, including rollback; with no binding it aborts on root
  drift (`LAUNCH_PROJECT_CHANGED_MESSAGE`). Each step has
  `withDraftLaunchTimeout` (90 s).

**Composer state**

- **An existing chat never shows an empty model.** The model resolves from the
  summary's `modelId`, its `model`, its preset, the newest `done` naming a model
  (`resolveTranscriptComposerModelId`), then raw `model`; until then "Loading
  model…". The fallback never swaps an existing chat's model.
- The locked summary read retries (1, 2, 4, 8, 15 s, then every 30 s).
- No warmup on model selection; the new model binds on Send.
- **Native permission updates serialize** (`pendingNativeControlUpdateRef`);
  `submit()` awaits it.
- **Inbound mode changes re-seed the composer** on `session_meta_updated`.
- **A model change made somewhere else reaches every open copy.** Each save of
  the chat state compares the model, the preset and the effort with what it
  last sent (`announceSessionModelIfChanged` in `agentChatService.ts`) and
  sends `session_meta_updated` with `provider`, `model`, `modelId`, `presetId`
  and `reasoningEffort` together (null = cleared), so every change path
  (the CLI, an agent, a fallback, the provider itself) sends it. The desktop
  and web pane patch the summary; the iPhone keeps the change with a stamp
  (`chatLiveModelChanges`) and reads the summary again, also for a chat on a
  computer that is not the focused one. An unsent model pick in the prompt
  box stays. The notice refreshes the Work list and does not move the chat
  up.

**Menus and chips**

- **Triggers are cursor-relative** (`shared/composerTriggers.ts`). A slash needs
  a word boundary before it and no whitespace or `/` inside; do not add
  `startsWith("/")` gates. The rich editor detects on DOM text around the caret
  (`getRichTriggerContext`).
- **Chip selection marking must stay cheap**: the `selectionchange` listener
  and `MutationObserver` (`childList` + `subtree`, never `characterData`) exist
  only while the editor is focused and holds a chip; DOM writes coalesce into one
  rAF.
- **The rich caret has its own offset space.** `composerCursorOffsetAt` reads
  it and `composerPointAtCursorOffset` resolves it: raw text lengths, each chip
  as its token, one for a line break or a block edge, and nothing for a context
  card. That pair is the inverse of itself, so a caret read and put back lands
  in the same place. The serialized draft is the other space
  (`serializeComposerDom`, `serializedComposerOffsetAt`), where runs of spaces
  collapse and a context card counts as a space; comparing one space against the
  other pulls the caret short and can leave a just-pasted link's caret inside its
  chip.
- **Smart-link presentation is not prompt storage.** The full URL stays in
  `data-composer-chip-text` and the draft.

**Transcript**

- **Event identity is never the sequence alone.** The host seeds
  `managed.eventSequence` from the transcript's max on hydration
  (`readTranscriptHydrationState`); iOS keys on `sessionId:timestamp:sequence`.
- **`isAskUserToolName` does not match `AskUserQuestion`** (that would draw two
  cards, one unanswerable).
- **Virtual-scroll drift.** Unstable row keys make the list jump; a resize above
  the viewport needs `handleMeasure` → `reconcileMeasuredScrollTop`.

## Pane layout

`AgentChatPane` subscribes to the session's events, derives rows, turn state,
pending inputs (`derivePendingInputRequests` then `resolvePendingInputs` against
the summary, in the `resolvedPendingInputsBySession` memo every reader uses),
the task list, schedules, subagents and diff summaries, resolves a
`ChatSurfacePresentation`, and mounts header, list, composer and panels.

In an open Work chat the composer floats over the transcript;
`chatComposerOverlayInset.tsx` writes its height onto the transcript's padding
and the overlays. An empty draft reserves no side pane.

### Empty draft surface

Wordmark, composer, a **launch shelf** (`DraftMachinePicker`, a compact
`LaneCombobox`, Shell and Import), the activity module, and the import hint.

- Machine and lane are separate controls. The lane list is only the picked
  machine's lanes plus auto-create; each machine has its own main checkout.
- **Lane remap** after a machine change (`remapDraftLaneToMachine`): same id,
  else the new main checkout for an old one (`findPrimaryDraftLane` prefers
  `laneType === "primary"`), else the same name, else the main checkout. A lane
  handed in with its machine (`initialDraftMachineId`) is never remapped.
- **Loading hold:** a machine with no lane read yet shows `Loading lanes for
  <machine>…` and blocks send until the read lands, fails, or 12 s pass
  (`LANE_CATALOG_HOLD_MS`).
- On a machine switch, the draft keeps URLs, project-relative references and
  device-held files. It copies images and other files it can stage again.
  Returning to a project in the same draft reuses a staged copy when its
  machine, project and immutable source still match. Editing an attachment
  or restoring a draft starts a fresh copy history.
- Only attachments still moving after 500 ms show a spinner in the tray.
  A pending or failed transfer blocks Send. A notice identifies files and
  machine-specific selections left behind.
- **Configure a new lane** opens the New lane dialog in `configure-for-chat`
  mode (`CreateLaneDialogHost`): nothing is created; its recipe rides the
  launch as `ChatLaunchLaneConfig`, including `branchVars` (values for the
  branch pattern's custom `{variables}`, typed or filled by **Auto-fill**,
  which runs `agentChat.resolveBranchVars` on the lane's machine). An agent
  variable left empty stays the lane agent's to fill. The dialog's quiet
  **Change naming pattern…** link closes it and opens Settings › Lanes & pull requests › New
  lanes › Branch names (`lanes-git.new-lane-branch-pattern`).
- Shelf chrome is `.ade-chat-launch-shelf` in `renderer/index.css`. Keep its
  margin and padding in that CSS rule (Tailwind arbitrary values with CSS vars
  can silently fail).
- Over a scene picture, shelf and switcher frost with `SceneFrost`, never
  `backdrop-filter`.

### Header

- Title is `chatSessionTitle()`, else "New chat"; a lane button opens the lane.
- CTO and resolver surfaces override title, accent and chips via
  `ChatSurfacePresentation`.
- Lifecycle (settled, snoozed) is one chip in `StatusStrip`, not the header;
  the branch-drift chip shares that strip
  ([Lanes › Branch drift](../lanes/README.md#branch-drift)).
- "New since 9:12 PM" divider from the last-viewed time; streaming rows never
  move it.

### Retained chat subscriptions

`chatSessionRetention.ts` keeps a hidden chat's `agentChat.onEvent`
subscription for 5 min (`CHAT_SESSION_RETENTION_TTL_MS`, at most 4), so a
returning tab is current. It lives in the renderer on purpose: preload's remote
event pump polls only while a renderer callback exists. The visible pane owns
the only subscription and hands it over on hide (`retainChatSession`) and back
on return (`adoptRetainedSession`). Events batch every 250 ms.

A remote chat opened again within 5 s on the same connection reuses the summary
and thread comments of its last `chat.openBundle` (`remoteChatOpenBundle.ts`).
A reconnect, a write, a change to the chat or a newer bundle drops them, and so
does a hidden chat's subscription that ends (the cap or the 5 minutes), fails to
start or starts late: a chat nothing followed is read again. A pane that shows a
chat reuses them only if such a subscription followed that copy without a break,
so what a hidden preload read is asked for again. A change to the comments alone keeps the
summary. It carries the computer's whole list, so that list, even an empty one,
replaces the kept one and any read already out. A missing summary is never
reused, so its retry asks the computer.

### New-lane launches

A chat or CLI on "Auto-create lane" opens at once while the brain sets up the
lane. Contract: `shared/types/chatLaunch.ts`; words: `shared/chatLaunch.ts`.

- Stages come from the host (fetch base, check out files with percent, template
  / environment, start agent). The optimistic snapshot predicts them until the
  host answers.
- **Foreground chat:** the sidebar row, prompt bubble and setup card appear in
  the same frame. Sends during setup go to `chatLaunch.queueMessage` in typing
  order. Once the chat exists, stand-ins yield to real rows (the card becomes
  the `ade_card` `lane_setup` row, `cardId` `lane-setup:<launchId>`). If two
  post-launch Work reads omit the chat, DAEX checks its ID on the hosting
  computer. Work shows the returned status until the chat appears on the page.
  A failed lookup keeps the last known row. A confirmed deletion or archive
  removes it. Rechecks are limited to one per 30 seconds.
- **Setup card:** stages, Start now (during environment), Cancel; on failure
  Retry, Start anyway, Delete. Cancel/Delete confirm, delete the lane and chat,
  and put the prompt back in the composer. A cancel never applies to a launch
  whose agent already started.
- **Background chats and CLI launches** show in the Launches slide-out (this
  window's launches only). CLI launches stop at `awaiting-client`;
  `useChatLaunchCliDriver` starts the PTY and reports with `completeClient`.
- **Render cost:** the store writes once per frame, unchanged stage objects are
  shared, durations read one 250 ms clock, the rail is compositor-only.
- **Send animations** (composer dock glide, first-message flight, departing
  draft chrome) animate transform/opacity only, skip under reduced motion,
  resource pressure ≥ 3 or a hidden window, and end at once when the reply's
  first text shows (`settleSendHandoff`).

## Composer

### The status row

One `StatusStrip` of `StatusChip`s sits on the prompt box's top edge
(`composerStatusStrip` in `AgentChatPane.tsx`). A chip that only informs has an
X (`hide`): it hides the chip for this chat, on this device, across reloads,
until it says something else, or until what it said ended and happens again
(`useChipHideReset`). The hides live in `renderer/lib/bannerDismiss.ts` under
`chip:` keys, which do not expire (newest 500 kept).

| Chip | X |
|---|---|
| Settled, Snoozed; Reconnects on send; New integration added / Integration changed / Integration removed; an effort or fast-mode change that waits (`PendingSettingsChips.tsx`); Setup failed | Hidden for this chat |
| Lines changed (`+12 -3`) | Hidden for this chat for good: the count moves with every edit |
| `<server> needs sign-in` | Hidden for that server in every chat, until it is signed in and needs a sign-in again |
| Plugin didn't load | Hidden in every chat on that computer, per plugin and reason |
| Compact first, Slow connection, Now on `<branch>` | Their own X, with their own rule |
| Usage limit, On another branch, Send is off, Setup running | None: something runs, or the person must decide |

**Plugin X didn't load · Details** (`ClaudePluginErrorsChip.tsx`): Claude Code
names the plugins it left out in `plugin_errors` of the `init` that opens each
turn. `readClaudePluginErrors` (`shared/claudeAgentSdkFields.ts`) keeps up to 20
as plain text, without a plugin that loaded but lost one part, and the brain
carries them as `claudePluginErrors` on the session summary and
`session_meta_updated` (live only). Claude Code 2.1.354 names a missing or
disabled dependency and a plugin folder that would not load. It says nothing in
`init` about an installed marketplace plugin whose manifest is broken or whose
folder is gone (`claude plugin list` does). A running chat keeps its answer
until its agent restarts.

The iPhone draws the waiting effort / fast-mode change with the same X
(`WorkPendingSettingsChip`); it has no plugin or integration pill.

### Turns, failures and limits

- A failed turn is one `TurnFailureCard`. With nothing to fix it is a quiet row:
  the title, **Retry** (resends the original prompt in the same thread) and
  Details. With a way out (a DAEX Free Models refusal, a free model's failure)
  it is a card: the mark of whose failure it is, one sentence, and that step as
  the one filled button. The words are never amber; only the glyph or the
  mark's dot is. Usage limits have no Retry; `UsageLimitChip` owns them from
  `AgentChatSessionSummary.usageLimitResume`: resume countdown, Cancel /
  Resume, and **Continue on <account>** when another account has room. A DAEX
  Free Model has no chip (nor the iPhone's pill): its card says which limit it
  was, when it ends and what to do.
- **Deferred model handoffs:** a new model in an existing chat changes only the
  composer until the next send. A `model_handoff` divider appears only when the
  provider group changes.

### Input

- Paste is plain text; large text pastes (> 3,000 UTF-16 units or 40 lines)
  become a file attachment (`shouldPasteTextAsFile`) whose text is read back
  into the message at send.
- **Smart links:** a completed HTTP(S) or `daex://` (also `ade://`) URL becomes
  an atomic chip; the literal URL is what the agent gets.
- **Chat-context chips:** select assistant output → Add to chat; serializes an
  `<ade-chat-context>` block.
- **Slash commands** merge local commands, SDK commands, command files and
  skills (`.claude/skills`, `.agents/skills`, `.ade/skills`, `.codex/skills`,
  `ADE_AGENT_SKILLS_DIRS`, bundled roots) through `ade.agentChat.slashCommands`.
  Only a local `/clear` is intercepted. `isProviderSlashCommandInput` reads
  `"/rebase the lane?"` as text.
- **File search** `ade.agentChat.fileSearch` (40 ms debounce, stale guard).
- **Issue context:** Linear and GitHub issues attach via the overflow menu and
  are recorded on the session. PRs are not attachable.
- Dragging a Work row onto a composer inserts an `@chat:` / `@term:` chip.

### The command menus

`ChatCommandMenu.tsx` draws menus from a `ComposerTrigger`:

- **`@`**: recent rows by kind (chats, lanes, terminals, PRs, machines, MCP
  servers, people, files); a kind word (`@pr`, `@mac`, `@mcp`, `@people`, …)
  narrows; any other query ranks the rows inside each kind and puts the kind
  with the best match first. Selection inserts an opaque pointer
  (`@chat:<id>`, `@lane:<id>`, `@term:<id>`, `@pr:<id>`, `@mac:<id>`,
  `@mcp:<name>`, `@person:<source>.<id>`) shown as a chip
  (`shared/chatMentions.ts`).
- **People** come from the chat machine's Linear workspace and the repo's
  GitHub assignees (cached 5 min). A person mention is context only; the agent
  assigns or notifies only when asked. A resting DAEX Cloud chat shows none.
- **`#`** lists PRs reachable on the chat's pin.
- **`/`** groups Commands, Skills and MCP prompts
  (`shared/slashCommandSections.ts`).
- Stale results count as loading, so no false "no matches" fires.
- **Dismissal** (`isComposerTriggerDismissed`): extending a dismissed query
  stays dismissed. Three close calls: `closeCommandMenu()` (resolved),
  `dismissCommandMenu(trigger)` (Escape, no-match), and
  `closeCommandMenuKeepingDismissal()` (cannot open now; touch no dismissal).

### Attachments

- Drop anywhere, paste or pick. A pending image holds its place as an uploading
  token at the caret; a failed save keeps tile and token with **Retry** /
  **Remove**.
- Clipboard images are fitted under the paste cap
  (`encodeClipboardImageWithinCap`). HEIC converts to JPEG on macOS only.
- On macOS desktop, Cmd+V arms an 80 ms native clipboard-image read for a paste
  event that carries nothing (an untranslated screenshot flavor). A paste
  carrying text (plain, or HTML with words) disarms it in `handlePaste`. Left
  armed, it parks an uploading token at the pre-paste caret and removes it,
  leaving the caret left of the link or text just pasted.
- **Staging mode** is asked of the chat's machine once per batch: `copy` (this
  machine), `upload` (streamed HTTP route on the host) or `base64`. Dropped or
  picked files with a path stage by path up to 50 MB; pastes and hosted-web
  files take base64 (10 MB). Limits: `shared/chatAttachmentLimits.ts`.
- **A resting DAEX Cloud computer:** copying a file would wake it, so while the
  chat's computer rests (`useChatRuntimeScope().machineRests`) files stay on
  this device under `ade-held:<id>/<name>` (`heldChatAttachments.ts`, ≤ 64 MB in
  memory). The send copies them first (`prepareDeviceHeldForSend`); a failed
  copy sends nothing and restores text and files. A send with files always goes
  direct, never through the account queue. Held files also go to IndexedDB, so
  a reload keeps them; an account change clears them
  (`registerAccountOwnedCache`). On DAEX Web each stored file names its
  account, and only that account reads it back. A check that can't wait calls
  `hydrateHeldAttachments` first.
- **A draft's pictures outlive the page and the link (DAEX Web).** A browser
  discards idle tabs, and a deploy reloads them. Home keeps its unsent draft in
  the tab's session storage on `pagehide` (`homeLayout.ts`, 7 days, this
  account only), with its project and computer: a destination that is gone is
  picked again, never replaced. A sent prompt no chat took (60 s with its project out of front, 5 min with it in front) goes back to
  Home the same way (`homePromptHandoff.ts`). A picture this window attached is drawn from the window's own
  bytes before the machine is asked (`attachmentImage.ts`), and a preview that
  failed on the link reads again (`useImagePreviewRetry.ts`). A machine binding
  that goes away for a moment is a dropped link, not a move: the upload stays,
  or fails with Retry. An upload still running at a reload is lost.
- **The toolbar stays on screen.** The prompt box grows to 200 px, or to
  `--composer-editor-cap` when that is lower, then its text scrolls. A new chat
  sets the cap from the room its other rows leave (`DraftComposerFit.tsx`; the
  logo goes first), Home sets it in `ProjectWelcomePage.css`.
- **A send stays with its chat.** One pane shows many chats, and a send that
  wakes a cloud computer can take minutes. `submit` reads the chat's machine,
  model picks and ad target at Enter and uses them to the end; never read an
  open-chat ref after an `await` there. Each chat has its own send lock
  (`setChatSending`). A failure after another chat opened puts the text in its
  own chat's draft and shows a toast with **Open chat**.
- **A failed send never drops words.** Its text, files and context join what
  was typed or attached since in the open composer (`putSendBackInComposer`);
  if the message shows up after all, only its own part comes out. A chat that
  is not open takes it in its saved draft, but it joins a newer draft there
  only when it never left this device (`keepFailedSendElsewhere`). A send that
  may still arrive never joins a newer draft. When no draft takes the words, a
  toast offers **Copy message**.
- **Stable draft IDs.** Each inline attachment chip carries its draft ID
  (`data-composer-attachment-id`; the path when no ID is known), so removing
  or reordering a file never re-points another chip. Draft snapshots save an
  `attachmentOrdinalIds` map (ordinal → ID) and restore chips to the right
  files. An upload still in flight keeps a serialized placeholder in the draft,
  which is stripped before send.
- **Annotate.** The shared image preview popup has an **Annotate** action that
  lazy-loads `ImageAnnotator`: Pen, Highlighter, Arrow, Rectangle, Ellipse,
  Text, Numbered callouts, Blur to hide (an opaque, source-independent mosaic
  redaction), Crop and Eraser, with Undo/Redo and single-key tool shortcuts
  (D, H, A, R, O, T, N, B, C, E; Cmd/Ctrl+Z, Ctrl+Y, Cmd/Ctrl+Enter to save,
  Esc to cancel). Saving flattens to PNG and stages it to the chat's target
  machine by pin, replacing the draft attachment. The original bytes are kept
  by draft ID (`draftAttachmentSources.ts`) for **Revert to original**, and
  cleared on send, removal or account change.
- **iOS** restores draft attachments per ref in order by stable ID; a ref it
  cannot resolve (offline, cancelled) stays in the draft rather than being
  dropped. Draft image previews open a native PencilKit markup sheet
  (`PKCanvasView` + `PKToolPicker`, `WorkImageAnnotatorSheet.swift`).
- Parallel launches cap at `PARALLEL_CHAT_MAX_ATTACHMENTS` (12).

### Attachment handling

- If an upload loses its connection, the composer retries that file once. The
  desktop waits one second. DAEX Web waits at least one second, then up to 15
  seconds for its own link to be back. The draft stays unsent. Removing the
  image, changing chats, switching the destination or, on the web,
  disconnecting cancels the pending retry. A second failure leaves the usual
  manual retry, which is a new upload. The composer never repeats a clipboard
  read, a conversion or a send.
- The web project uploader retries a small image with the same command ID so
  the host can return its existing copy. An interrupted chunk restarts the
  upload. A lost final reply only requires another finish request. A host
  restart clears these records. Cancelling leaves any stored file in place.
  See [Chunked staging](../sync-and-multi-device/README.md#chunked-staging-for-file-shaped-attachments).
- Tray (`ChatAttachmentTray`) for composer and sent messages; preview modal uses
  the Files viewers on the chat's machine.
- Prompt grammar (`shared/attachmentLabels.ts`): the k-th image is `[Image #k]`,
  the k-th file `[File #k: <basename>]`; tokens resolve by ordinal.
- Image types sent as bytes: `PROVIDER_IMAGE_BYTE_MEDIA_TYPES` (JPEG, PNG, GIF,
  WebP); others go as a text reference. Inlined images are fitted
  (`fitImageForProviderInline`); a big file degrades the message, never fails
  the turn.
- Image reads go through `readAttachmentImageDataUrl(path, pin)` on the chat's
  machine; a remote path is never read locally.
- **Remote hosts** with `features.attachmentUploadV1` take a streamed upload
  (single-use ticket from `chat.createAttachmentUpload`, POST to
  `/ade-attachments/upload`); others use `chat.saveTempAttachment` (10 MB).
  iOS documents and videos and DAEX Web project uploads use the chunked
  `chat.beginTempFileAttachment` contract (50 MiB) on compatible hosts.
  The web project uploader can send images up to 512 KiB in one
  `chat.savePrivateTempAttachment` request when the host lists the action
  and the image bytes match the filename extension.
- Writes to `<projectRoot>/.ade/attachments` follow
  `shared/chatAttachmentStagingFs.ts` (UUID name, checked extension,
  containment).

### A slow or dropping link to the chat's machine

See [Remote runtime](../remote-runtime/README.md#a-slow-or-dropping-link).

- A `Slow connection · <rtt> ms` chip shows in slow-link mode.
- **`clientSendId`:** an unconfirmed send keeps its id per chat and payload, so
  a retry never writes twice. The brain writes the id on the message
  (`user_message.clientSendId`); a pane that sees it treats the send as
  delivered. A steer's first row carries it too (`chat.steer` takes
  `clientSendId`); its later rows name only the steer. A send through the
  account's queue does the same: its retry goes under the same id, which the
  account takes once, until the queue or the chat shows what became of it.
- **A message to a busy chat** shows at Enter (`outgoingMessages.ts`), marked
  "Sending…", where it will stay: in the conversation, or in the queue above the
  box. It gives way to its row by send id or steer id. Several go out one after
  another; one still waiting for its turn is saved to the chat's draft when the
  window goes away. Stop with "clear" gives back every one the agent does not
  have: the brain refuses one that came in before the Stop. An ordinary send
  whose queue is full comes back too (`chatQueueFull.ts`). The same words count
  as a repeat of an earlier send only when that one was in doubt at Enter.
- **A row that does not come.** When a message has arrived and the chat does not
  show it, the pane reads the chat's newest part again, up to four times
  (`useChatFeedCatchUp.ts`). A read that failed does not count as the last, and
  for a message sent over a minute ago one that worked is enough. It also reads
  once each time the live feed says it may have missed something.
- A send that lost its answer holds the words up to two minutes (ten for
  another machine) while it checks the chat.

### Prompt history

↑ on the first line recalls prompts (this chat first, then recent prompts on
this device); ↓ past the newest restores the draft. **Search prompt history**
(Ctrl+R on macOS, Ctrl+Shift+R elsewhere).

### Drafts and scheduled send

Cmd/Ctrl+S saves the prompt as a runtime draft (claim-first restore, schedule
form). See [drafts-and-scheduled-send.md](drafts-and-scheduled-send.md).

### Model, effort and Fast

- **Catalogs** load per machine bucket (`runtimeCatalogCache.ts`, ≤ 8 buckets,
  no fallback to another machine's bucket): 30 min after a live probe for
  Droid/OpenCode, 30 s for LM Studio/Ollama. A provider change on a
  machine invalidates its buckets (`invalidateRuntimeCatalogScope`).
- **Allowlist mode** (`availableModelIdsOverride`) limits selection to exactly
  those ids.
- **Reasoning effort:** `ReasoningEffortPicker` (one bar per tier); last effort
  per family (`useReasoningByFamily`). A chat's saved level always shows, read
  only, when the visible ladder lacks it. Models that support Codex
  **Persistent** mode (`"persistent"`, e.g. GPT-6.3 Astra) keep the linear
  effort slider (`Light`…`Ultra`) and show a dedicated **Persistent** toggle
  row directly underneath (desktop and iPhone); toggling it off restores the
  prior linear effort, and turning it on lights up the composer effort frame.
- **Message actions** sit under the levels in the same box ("For this
  message"). They are the agent's own features that DAEX has screens for,
  started the way the agent starts them: Antigravity Swarm, Boost, Teamwork
  and Workflow (`/swarm`, `/boost`, `/teamwork`, `/run-workflow`), Claude
  Workflow (the keyword `ultracode`) and Batch (`/batch`), Codex Review
  (`/review`), and Goal (`/goal`) for every agent. A goal agent with no goals
  shows Goal greyed with the reason. Claude's Ultrathink is the first chip.
  - Each action is text in the draft, so the draft is the only state. Typing
    the command turns its chip on, and sending clears it with the draft. A
    command starts the message and replaces another action's command. A
    keyword goes first, or at the end when a command starts the message.
  - The table is `shared/composerMessageActions.ts`. The rich editor edits its
    own text nodes (`setMessageActionInEditor`, `composerChipDom.ts`), so
    chips and links survive. A keyword inside a link chip does not count.
  - Claude's Workflow chip stays on and locked while the effort is Ultracode
    (`MESSAGE_ACTION_EFFORT_LOCKS`). A side chat shows only Ultrathink; a
    lane-share guest gets only the keyword actions.
  - The trigger names the action that is on ("High · Swarm"). A model with no
    levels (Antigravity) gets an "Actions" button with the same box. Copilot
    Auto's Fusion box shows the chips too.

  - iPhone: the model picker's footer has an Actions menu beside effort and
    Fast (`WorkComposerMessageActions.swift`), for an open chat and a new
    chat's first message. It reads `WorkMessageActionsCatalog.swift`, which
    `apps/desktop/scripts/generate-ios-message-actions.mjs` writes from the
    desktop table; CI runs it with `--check`.
- **Codex Daybreak** sits under the levels when `model/list` offers a cyber
  program for the account (`shared/codexDaybreak.ts`). Codex 0.172's
  `daybreakAvailability` also shows it off and locked: `enrollmentRequired`
  adds **Enroll in Daybreak** (`https://chatgpt.com/cyber`, the link Codex's
  own TUI gives), `unavailableForModel` says the model has none. A chat with
  Daybreak already on can always turn it off. The catalog is read over the
  chat's pin, as that machine's OpenAI account.
- **Fast** lives on the model row. With `fastModeAllowed === false` there is no
  Fast control and a chip press points to Settings → Chat → Fast mode. The chip
  reads "on" only on the selected row. Codex Ultrafast cycles Off → Fast →
  Ultrafast where offered. See
  [Provider service tiers](agent-routing.md#provider-service-tiers-fast-mode).
- **Handoff jobs:** a `HandoffLaunchJob` placeholder shows in the Work sidebar
  until the chat exists. Fork is the default when `providerSupportsHandoffFork`.

### Model hint (Jev)

`useComposerModelHint` suggests a model/effort for a new chat's first prompt
via one `ai.jevDecide` (`model_hint`) after 700 ms idle. It shows only at ≥ 0.7
confidence (cheaper models at 0.9 and only if the user tends to accept them),
never acts by itself, and is hidden while a turn runs, for Custom presets,
parallel launches, or on failure. Settings: `ai.chat.smartDecisionsEnabled`,
`ai.chat.modelHintMode` (`model_and_effort`, `effort_only`, `off`). History:
`ade.modelHint.history.v1` in `localStorage`. Calls use `modelRuntimePin`.

### Newer version (ADE-300)

When the composer's model has a newer version the chat's machine can run, a
strip above the prompt box says "A newer version is out: Fable 5.2." with
**Switch** and **×** ("Fable 5.2 is out" in a narrow box). It never switches
by itself.

- **Data.** A registry row names the provider's next version in
  `successorId` (`shared/modelRegistry.ts`). `findModelUpgrade`
  (`shared/modelSuccessors.ts`) follows the chain to its newest member in the
  composer's own list (`composerAvailableModelIds`, the chat machine's). A
  model reached through another harness (OpenCode, Pi, Droid,
  Copilot, Antigravity) is a twin: the same wire id, dashed or dotted, in the
  id's last segment, so its newer version is the same id with the wire id
  swapped. Pairs today: Claude Fable, Opus and Sonnet; Codex Sol, Astra,
  Terra and Luna; Muse Spark; Grok. Qwen, Kimi, Devin and Copilot's own rows
  list no older version.
- **Switch** is a pick through the composer's own handler: a new chat changes
  now, an open chat applies it with the next message.
- **×** turns that pair down on this client (`modelUpgradeMemory.ts`,
  `ade.chat.dismissedModelUpgrades.v1`, `from>to`, at most 64); a later
  version is offered again. Picking an older version by hand in the picker or
  `@` menu turns its pair down too.
- **Placement.** The strip is a `ComposerStrip` (`ProviderSignInSlot.tsx`),
  the sign-in strip's frame in the newer model's tint. With the sign-in strip
  it stacks as one tab (`ComposerNoticeStack`), sign-in first; while the full
  sign-in card is open it steps aside.
- **Hidden** while a turn runs, when the picker is locked or hidden, for a
  Custom preset, and on parallel and Devin Cloud drafts.
- **The picker** shows "Previous version" in an older version's detail line
  (`newerVersionOf`).
- **iOS** mirrors it (`WorkModelUpgrade.swift`, same key). iOS has no sign-in
  strip, so there is no stacked tab; the sign-in card hides the strip.

### Voice

- **Settings → Voice → Dictation** shows the size of the downloaded model.
  Remove it here even when voice input is off. Finish recording or setup first.
  Removal affects only this computer. Download it again to dictate offline.
- **Dictation** opens the microphone on press. The dune rises immediately,
  then follows the first 16 kHz mono audio samples without restarting the
  animation. The timer starts with those samples. A warm local Parakeet Ultra worker
  decodes overlapping previews. Done transcribes the complete recording so a
  pause or a mid-word split cannot change the final wording. A complete preview
  followed only by digital silence can be reused. Older binaries still work on Done.
  Enter finishes into the original draft and copies the result. A second Enter
  during finishing sends only if the text lands in that composer. Escape or Cancel
  leaves the draft unchanged. Recording stops automatically at five minutes.
- While you work elsewhere, the top bar and macOS menu bar let you return,
  finish or discard. Only status and controls travel between windows on the
  same computer. Closing the recording window ends capture. If the original
  chat pane is gone, the text goes to its saved draft when available.
- **Voice conversation:** see [Voice conversations](#voice-conversations).

### Toolbar controls

- Overflow `⋯` (`ComposerOverflowMenu`): issue context, account, parallel
  models, iOS / App Control toggles; one entry renders as a plain button.
- **Account entry** only on a new Claude or Codex chat with a real choice; the
  pick travels as `instanceId`.
- Send is a split control; its caret offers background launch.
- Permission controls use `PermissionModePicker` (Claude, Codex presets,
  OpenCode modes); popovers portal to `document.body`.

### Parallel and auto-create launches

- **Parallel mode** (empty Work draft): slots with model, effort, mode and
  permissions; Send needs two or more.
- **Brain-owned auto-create:** a single-model local launch on Auto-create lane
  picks session and lane UUIDs, names the lane deterministically, inserts an
  optimistic snapshot and fires `chatLaunch.start` (args from
  `buildChatCreateArgs`).
- **Renderer-owned chain** (`launch/rendererOwnedLaunch.ts`): existing lane,
  parallel, or a runtime without `chat.startLaunch`. A
  `DraftLaunchJob` goes `creating-lane` → `starting-session` →
  `sending-prompt` → `ready` / `failed`.
- A foreground result opens only if no new draft was requested since Send
  (`markNewDraftRequests`, `launchMayOpenItsSession`, per project tab).

### Staged messages and sending during a turn

Queued messages show above the input as `PendingSteerItem`s with edit (cancel
with `requireQueued: true`), cancel (`ade.agentChat.cancelSteer`) and the
immediate actions the provider allows.

Per provider (`ACTIVE_TURN_DISPATCH_MODES`, `queuedSteersCanReorder`,
`providerStopModeSupport` in `shared/types/chat.ts`; unlisted = queue only):

| Provider | Mid-turn modes | Reorder staged rows | Stop ends background work | Stop can keep the queue |
|---|---|---|---|---|
| Claude | inline, queue, interrupt | yes | yes | yes |
| Codex | inline, queue | no (app-server queue) | yes | yes |
| Muse | inline, queue, interrupt | no | yes | yes |
| OpenCode | inline, queue | no | yes | yes |
| Pi | inline, queue | yes | no | no |
| Copilot | inline, queue | yes | no | no |
| Kimi | queue, interrupt | yes | no | no |
| Droid | queue | yes | no | yes |
| Grok, Devin | inline (partial), queue | yes | no | no |
| Qwen, Antigravity | queue | yes | no | no |

- A refused inline dispatch returns `{ dispatchedAt: null }` without throwing;
  the row stays staged with one notice. A refused inline send (Grok Build's interject failing, a Devin build
  without mid-turn prompts or a Devin Cloud chat) is staged with the same notice.
- Grok and Devin inline is partial (not yet live-checked) and desktop-only; the
  iOS composer still offers them queue only.
- `stagedSteerHint` names what this pane can really dispatch (from
  `capability.modes`).
- Reordering (drag or keys) calls `ade.agentChat.moveSteer`; only DAEX-held
  queues move.
- **Mid-turn split Send** (`ActiveTurnSendButton`): **Send during turn**,
  **Send after turn**, **Interrupt & send**.
  A mode with no wired handler falls back to queue, never interrupt.
- **The CTO composer never offers Send after turn** (its steer queue cap is
  zero; `liveRedirectOnly`).

### Stop choices

Stop is a split control over `shared/chatStopModes.ts`: **Turn only**
(`stop_only`), **Turn + queue** (`stop_and_clear`, default), **+ background**,
**+ queue + background**, and with spawned chats working **+ child chats** /
**Everything + child chats** (depth-first). `providerStopModeSupport` disables
rows a provider cannot honour. Codex stops background work via
`thread/backgroundTerminals/terminate` (never user shells). The choice is kept
per chat and drives `Cmd+.`. CLI: `daex chat interrupt --stop-children
[--stop-background]`, `daex chat stop-task <session> <taskId>`.

### Run in background (Claude)

A main-thread Claude Bash/PowerShell call that has run for 2 s
(`COMMAND_BACKGROUND_REVEAL_MS`) shows **Run in background** on its row
(`ChatCommandBackgroundAction`, iOS `WorkToolCardView`). It calls
`chat.backgroundCommand` (`daex chat background-command <session> <itemId>`),
which is the Agent SDK's `Query.backgroundTasks(toolUseId)`: Claude Code's own
Ctrl+B for that call. The call returns "running in the background" to Claude at
once and the turn carries on (Claude usually ends it), so the person keeps
chatting. The command is then a background task like one Claude started: the
chat shows **Background work**, the Stop menu counts it in "Turn + background",
a plain Stop leaves it running, and its task notification wakes Claude with the
result. A call Claude started with `run_in_background`, a subagent's call or
another provider's command shows no action (`providerSupportsCommandBackgrounding`).

### Context meter and Compact first

- `ContextUsageDial` shows a percent only for `state: "measured"`; the tick
  marks `compactAtTokens`. The popover offers **Compact now** for Claude,
  Codex, Pi, OpenCode (when it lists `compact`)
  (`manualCompactAvailable`).
- **Compact first:** when the estimated cache lifetime has elapsed and
  measured context is at least 200k tokens
  (`COMPACT_FIRST_MIN_TOKENS`, `shared/compactFirst.ts`), a chip offers to
  compact before the next send. `chat.send` carries `compactFirst: true`.
  Claude queues the message behind a `/compact` turn; others wait for the
  compaction (≤ 90 s, `COMPACT_FIRST_INLINE_WAIT_MS`) then send. A failed
  compaction sends with the full chat and a notice. Setting: `ask` / `always` /
  `never` (Claude `ask`, others `never`).
- Claude warm timer (`always`, 1 h cache): compacts 54 min in
  (`warmIdleCompactionScheduler.ts`).
- Claude cache lifetime: `claudePromptCacheTtlOfWrites` stores
  `promptCache: { ttl, since }` per session; `ClaudeCacheTtlBadge` counts down.
- A DAEX Cloud send through the account queue carries the choice in
  `CloudChatMessageSettings.compactFirst`.

### Pending input in the composer

- **Questions** replace the textarea (`AskQuestionComposer`); picking marks,
  `Next`/`Enter` advances.
- **Blocking input locks the composer**; the service refuses sends with
  "Answer or decline the pending request before sending another message."
- **Codex non-blocking questions** (`isBlocking: false`) sit above an open
  composer.
- **Sending while an approval waits declines it and redirects**
  (`isRedirectablePendingRequest`): `submit` declines every waiting card via
  `respondToInput` first; a failed decline sends nothing.
- **Still hard-locked:** ACP runtimes, Codex plan approvals, and
  user-only cards (`isUserOnlyConsentCard`: secrets, consent, MCP App calls).

### Launch memory

Last launch settings are kept per machine in
`ade.chat.lastLaunchConfig.v1:<surfaceProfile>:<kind>` (no project or lane).
The brain-side record is [Machine launch defaults](agent-routing.md#machine-launch-defaults).

### ModelPicker structure

`renderer/components/shared/ModelPicker/`:

| Module | Role |
|---|---|
| `ModelPicker.tsx` | Trigger and popover; Fast chips, `<Model> Fast` label, and hover `@` / `Browse all models…` tag mode. |
| `ModelPickerContent.tsx` | Search (with inline refresh icon), rail, flush underline source tabs (hover-only scrollbar), virtualized list (fixed 50 px rows), and immediate-commit `ConnectionSelector`. |
| `ModelPickerRail.tsx` | Provider tabs in a fixed order shared with web and iOS; Free models tab. |
| `ModelListRow.tsx` | Row: logo, name, Sign in, capabilities, Fast slot, star, hover `@` tag button. |
| `modelCatalog.ts` | Merge catalog and registry per machine scope (no cross-machine fallback). |
| `runtimeCatalogCache.ts`, `sharedCatalogFetch.ts` | Per-machine cache; one deduplicated fetch that reserves its bucket before awaiting. |
| `useProviderAuthStatus.ts` | Auth per family from `aiDiscoveryCache`, probing the composer's machine (keyed on `pin.key`). |
| `useModelFavorites.ts` | Favorites per account on the account server (`/account/model-favorites`); `localStorage` holds a copy and unconfirmed `{add, remove}` changes; a change queued under another account is refused (`account_changed`). |
| `useModelRecents.ts`, `useReasoningByFamily.ts` | Recents per client; last effort per family. |
| `ReasoningEffortPicker.tsx`, `MessageActionChips.tsx` | Effort levels, Copilot Fusion profiles, and the message action chips in the same box. |

A caller passing `providerAuthStatus` must itself listen for
`ade:ai-status-cache-updated` / `invalidated`, or Settings shows Connected while
the picker stays Off.

### Free models

With no plan, account or key, OpenCode Zen's free tier runs in DAEX's pinned
OpenCode. Rule: `shared/freeModels.ts` (`modelOnlyRunsInOpenCode`); iOS mirrors
it.

- The picker's Free tab lists the machine's free models (badges `free` /
  `ad-supported`); with no OpenCode yet it offers **Get free models**
  (`pinnedToolDownload` on the picker's machine).
- The machine's status carries `freeModels` (`freeModelsStatus.ts`):
  `nothingSignedIn`, `everSignedIn`, `preferredDefaultModelIds` (the manifest's
  `defaults.free`). With nothing signed in, the picker opens on Free, a fresh
  draft starts on a free model (not remembered as a launch default), and the
  sign-in strip offers **Use a free model**.
- A computer with no sign of any agent downloads OpenCode at launch
  (`agentToolDemand.ts`).
- Every read and download goes to the composer's machine (remote:
  `ai.pinnedToolStatus` / `ai.pinnedToolDownload`).
- **DAEX Free Models.** Gravity's hosted models (`shared/adeFreeModels.ts`,
  ids `opencode/ade-free/<alias>`), free because their chats show sponsored
  ads, on any plan. They come from the account (`CloudAccountState.freeModels`),
  not the machine, so every machine, DAEX Cloud and the web list them under
  **DAEX Free Models** with the **Ad-supported** badge while `available`:
  on the picker's Free page and in Search, Favorites and Recents, never on
  the OpenCode page, which keeps OpenCode's own free models.
  The Work chat composer and a chat without a project (Chats page, once the
  answer is `granted`) offer them; never in CLI mode, a subagent's
  composer, a parallel set, the CTO or an Upstream chat. They
  run in OpenCode on the chat's machine. Outside the US, Canada, the UK and
  Australia they are not listed.
  - **Consent.** The first pick opens `AdeFreeModelsConsentDialog.tsx`
    (an ad after each reply, powered partly by Gravity, best for work that
    isn't private): **Agree** or **Disable ads**. The answer is per account
    (`PUT /cloud/free-models/consent`). In the US outside California nobody is
    asked. After a no, a send stops with **Turn ads on** or another model
    ([DAEX Cloud](../ade-cloud/README.md#daex-free-models-starting-on)).
  - **Ads.** `SponsoredReplySlot` with `freeModelChat` shows an ad per
    finished reply once the answer is `granted`, with no DAEX Cloud computer
    (`instanceId: null`). Never in a subagent view.
  - **Watched only.** `useFreeModelViewer` reports the open chat
    (`POST /cloud/free-models/seen`) at once and every 4 minutes while
    visible; a send reports first when the last report is over 8 minutes old.
  - **Locked (GitHub rule).** While `free_github_gate` is `open`, Free accounts
    with no GitHub or a GitHub account under 30 days old are not locked (they
    run with the smaller daily limit on DAEX's own key, lifted by connecting an
    older GitHub account or adding a card with no charge). When
    `freeModels.locked` is set (a real hold: `used`, `checking`, or `no_github`
    / `too_new` while the safety switch is closed; a card saved with no charge
    or a paid plan unlocks them), the rows stay listed with a lock. A pick opens
    `AdeFreeModelsUnlockDialog.tsx` (the shared `CloudFreeGithubHold`):
    **Add a card (no charge)**, **Connect GitHub** when none is connected,
    **Not now**; `checking` offers only **Check again**. It waits for the
    card (window focus, every 5 s for 3 minutes, **Check again**), then the
    consent sheet, then the model is picked. Unlock first, then consent.
  - **Slowed and paused.** `freeModels.throttle` shows one line on the
    prompt box (`AdeFreeModelsComposerNote.tsx`); a refused turn
    (`free_models_locked`, `free_models_no_cards`, `adeFreeModelsRefusal.ts`)
    reads plainly in the transcript, and a reply refused for no ads still
    asks for its ad so the chat can run again (`lastFinishedTurn`).
    `free_models_no_ads` (own-key Free Models on a connection that gets no ads) has
    a **Switch model** button on its row, and `free_models_connect_github`
    (the smaller daily limit on an unverified Free account) **Connect GitHub** and **Switch model**
    (`failureActions` in `AgentChatMessageList.tsx`). The
    brain keeps the server's refusal (`adeFreeModelsRefusalOfError` in
    `classifyOpenCodeError`): its sentence is the error event's message and
    its `free_models_*` code the detail, never "Authentication failed" or a
    sign-in card. Any other refusal code shows the server's sentence. The
    ad that resets a paused meter re-reads the account so the note clears.
  - **Turning them off.** Settings > DAEX Cloud has a **DAEX Free Models**
    switch beside the add-ons (`CloudPlans.tsx`; iOS `CloudFreeModelsCard` on
    the cloud dashboard). Off saves the consent's no on the account, which
    stops them on every device and deletes the viewer records; on opens the
    consent sheet. With the answer `declined`, no picker lists the DAEX Free
    Models rows; a send in a chat already on one stops with **Turn ads on** or
    another model.
  - **Account level.** Consent, the viewer report and ad requests take no
    pin; only the chat's launch and turns go to its machine.
- **DAEX Cloud drafts.** A new chat on DAEX Cloud lists
  `GET /cloud/models?freeModels=1` (desktop and web fall back to the build's
  curated Antigravity rows if an older account-directory deploy omits them). The marker says this app knows free
  models, so free rows come (`free: { source, badge }`); an app without it gets
  none, and DAEX Free Models rows come only while their switch reaches the
  account. The picker gets
  `modelsFromAccount`, so the tab's machine is never probed, and the sign-in
  check never asks for a key for a free model. With nothing on the account
  to run a chat there, a fresh draft starts on a free model chosen from the
  account, not a machine; a DAEX Free Model with no yes yet, while they run
  for the person, asks for it with the consent sheet at Send, and a no keeps the message in the box with **Turn ads on** or another model
  ([DAEX Cloud › A new chat with nothing signed in](../ade-cloud/README.md#a-new-chat-with-nothing-signed-in)).
- **A held free plan on DAEX Cloud.** When `freePlan.github` holds a free
  account (why its hours are 0), the label above the box and a resting lane
  computer's Work tool (`cloudToolGate.tsx`) show `CloudFreeGithubHold` with
  the server's action: **Add a card (no charge)**, **Connect GitHub**,
  **See plans** or **Check again**. Spent hours still read as out of
  credits.

## Voice conversations

Desktop live voice calls support two engines behind one docked Bar D composer
strip (`VoiceCallBar.tsx`, `useCodexVoice` in `CodexVoice.tsx`, and
module-scoped lifecycle in `voiceCallConnection.ts`), configured in **Settings
→ Voice** (`VoiceSettingsSection.tsx`, `VoiceConversationSection.tsx`,
`DictationSection.tsx`):

1. **DAEX Voice (default, `gemini-live-1` over WebRTC):** Included on paid DAEX
   plans (`plus`, `pro`, `max`) via `apps/account-directory/src/daexVoice.ts`
   and `daexVoiceLedger.ts` (with silent daily user/fleet safety caps, confirmed
   token-revocation spend floors, and per-session settlement in
   `voice_usage_days` / `voice_sessions`), or with a user's own Gemini API key
   stored in the OS credential store (macOS Keychain, Windows DPAPI, Linux
   keyring) via `daexVoiceMainService.ts`. Desktop Main exchanges the single
   `:webrtc` SDP offer/answer so `rendererCsp.ts` stays locked down; audio and
   events flow directly peer-to-peer between Chromium and Google via
   `@google/genai/web` (`geminiVoiceTransport.ts`). The voice speaks in first
   person as the active chat agent or Scout (with prior written thread history
   embedded in `systemInstruction`), runs curated read-only workspace tools and
   reversible UI/watch actions in-process on the chat's owning brain
   (`geminiVoiceTools.ts`, `voiceLiveTrace.ts`), supports on-demand single-frame
   surface looks (`look_at_surface`), and hands mutating work off to the
   backing chat via `send_to_chat`.
2. **Codex Voice (`thread/realtime/*`, protocol `v3`, WebRTC):** Uses the
   user's ChatGPT Plus/Pro sign-in on the chat's machine. Automatic fallback
   switches between engines when the preferred engine is unavailable.

- Shown when "Voice button in chats" is on, either DAEX Voice or Codex is ready,
  and the composer is not a grid tile or parallel launch. A grid tile does show
  the call its chat is already on. The hosted web client also needs a computer
  that supports calls. Calling a sleeping Cloud Scout wakes it first
  (`scoutCallWake.ts`).
- Voice chat actions (`startCodexRealtime`, `stopCodexRealtime`,
  `getCodexRealtimeState`, `startGeminiVoice`, `executeGeminiVoiceTool`,
  `syncGeminiVoiceState`, `stopGeminiVoice`) are `ADE_ACTION_USER_ONLY` and
  carry the chat's pin for the whole call.

| Mode | Chats | How a request reaches the chat |
|---|---|---|
| DAEX Voice (`daex`) | any provider / Scout | Brain-side `geminiVoiceSession.ts` serves read-only lookups directly and delegates edits/writes/tests/orchestration via `send_to_chat` (`user_message` with `metadata.voiceInput`). |
| Codex native | Codex | Codex runs each hand-off as a turn on the chat's thread; DAEX adopts it. |
| Codex host | every other provider | A private `codex app-server` (MCP off, `codexMcpOff.ts`) with a relay thread (`codexVoiceHost.ts`); DAEX sends the spoken text to the real chat and narrates its turn. |

- `clientManagedHandoffs: true`: DAEX alone decides what voice says. Spoken
  requests are `user_message` with `metadata.voiceInput`.
- A final “no, stop” or “wait, stop” cancels the running turn even when
  recognition includes the previous request in the same sentence. A task
  such as “stop the server” still goes to the agent. During a hosted turn,
  isolated fragments like “into” stay in the transcript without steering it.
- Narration (`codexVoiceNarration.ts`) speaks sentence by sentence, drops code,
  and yields to the user (`BARGE_IN_HOLD_MS`). "End the call" closes it.
- Connection-owned loops (`voiceCallConnection.ts`) stay attached across
  tab/pane switches (`retainedInWindowCalls`). A call ends:
  - after 30 seconds of real silence. Quiet speech, the voice speaking, a
    running lookup, a followed turn and a reconnect hold it off; a muted
    microphone with nothing else running does not (unmuting resets it). One soft
    tone marks the last 10 seconds.
  - after 10 minutes, always (`VOICE_CALL_LIMIT_MS`). At 9 minutes the voice
    says so, and the call bar counts "Ends in 42s" in place of the time. A brain
    that sends `limitMs` warns and ends the call itself; the client only backs
    it up 5 seconds later. For an older brain the client does both (on ChatGPT
    the bar alone warns). It is a normal end (`ceiling_timeout`).
  - when the chat's computer stays unreachable (20 seconds DAEX, 15 Codex) or
    the microphone is unplugged. A shorter drop shows "Reconnecting", on the web
    too: the audio does not go through that computer.
  - on OS sleep, screen lock, sign-out or an account change
    (`IPC.voiceSystemSuspend`; on the web only sign-out). Each call and each
    start listens for itself, with the pin of the account that pays for it.
- While the call bar is off screen (another page, tab or project, a chat hidden
  behind another), the top bar and a pop-out's header show the call:
  name, time, Mute, End (`VoiceCallPill.tsx`, fed by `useLiveVoiceCall`). The
  bar reports its own visibility, so a mounted but hidden chat counts as off
  screen. The name goes back to the chat or Scout.
- `navigate_ui` runs in the chat's own project and beside the chat, which comes
  on screen first (`executeVoiceUiAction`). What did not open goes back to the
  voice as an error, never as "done". A Scout's call opens only web pages, a
  call on the web opens none, and a pop-out opens files, pull requests and lanes
  in the main window but no tools.
- A finished session leaves a `system_notice` `status: "voice_session"`
  (`VoiceSessionCard`) summarizing duration, lookups, handoffs, end reason, and
  expandable transcript.
- One live call at a time per window. A second one asks first ("You're on a call
  with Ada. End it and call Bob?"), from a button or a link
  (`confirmVoiceCallSwitch`). It ends the other one only once it is ready, so a
  failed start costs nothing.

## Chips

Every pill comes from `shared/chips.ts`: mentions, model and permission chips,
smart links, paths, and the transcript's skill, artifact, commit, branch and
web chips. A `Chip` carries a canonical `token` and a display `label`.

- Copy writes tokens to `text/plain` and labels to `text/x-ade-composer`
  (`shared/composerClipboard.ts`), so a chip pastes into another chat as a chip.
- Sent messages render through `splitTextIntoChipParts` (`ChipText.tsx`).
- `daex://` / `ade://` links go through `deeplinks.ts`.
- Folders are chips (pointers), never attachments.
- iOS ports the model and is held to `shared/__fixtures__/chipCases.json`.

### How a chip looks

`chipStyles.css` is the one look for the transcript and the composer, keyed on
`data-chip-kind` (the composer's DOM-built chips set it too). A chip is its
coloured text and icon at rest; the tint and border show on hover and focus.
Its negative block margin keeps a line of chips as tall as a line of text. The
colour names the kind: GitHub blue for PRs, issues and runs, violet monospace
for skills, teal for chats, machines and MCP servers, plain monospace for repo
things (files, commits, branches), the lane's own colour for a lane. On the
user's bubble every chip is white. The rules sit in Tailwind's `components`
layer, so a utility on a chip still wins. iOS mirrors it in `workChipInk`
(`WorkChatHeaderAndMessageViews.swift`).

### Model chips

Token `@model:<registry-id|pick.v1.*|pick.ref.v1.*>?effort=<level>&perm=<mode>`
(`shared/modelMentions.ts`, `shared/mentionConnection.ts`). Inserted from bare
`@` (leading with models, chats/lanes, machines, and scouts; files/terminals/MCP
live behind `@file` / `@term` / `@mcp`), the models-only `@@` shortcut, or
**Browse all models…** in the Model Picker. One row per `(model, harness)` with
inline source/account pickers and cross-machine / sign-in availability hints
(`useCrossMachineModelAvailability.ts`, never waking offline machines). Tab or
click opens `ModelChipPayerMenu.tsx` to edit account/key, thinking, and
permission (`composerModelChip.ts`). At send, `chatMentionService` expands it
into an `<ade-mention kind="model">` block with exact launch flags or
cross-machine / sign-in guidance (unknown model → `resolved="false"`). The
transcript chip offers **New chat with this model**.

### Active account & source in Chat Actions pane

`ChatAccountNote.tsx` pins the active account, starred API key (`••••••••<last4>`,
masked to `••••••••` in Streamer Mode), or provider source at the bottom of the
Chat Actions drawer for every chat. Compatible providers (Claude/Codex accounts
and keys, Antigravity Google ↔ Gemini API on Gemini models, OpenCode
connections) open a **Run this chat on** switcher; mid-turn switches pass
`queueIfBusy: true` (`chat.switchAccount` / `chat.updateSession`), validate the
target immediately, display `Next turn → …` (`pendingAccountSwitch`), and apply
when the active turn settles.

### Local files an agent embeds

Markdown image syntax for a local file goes to `ChatInlineMedia.tsx` (resolved
on the chat's machine, read via `streamFileBytes` over
`createPinnedFilesApi(pin)`, ≤ 100 MB): images inline, audio and video players,
other files as chips.

### File paths in a reply

Inline code becomes a file link only when it reads as a path
(`inlineCodeWorkspacePath` in `chatWorkspacePaths.tsx`): no spaces, web
address or shell characters; a multi-part path needs a file-shaped last part,
a leading `./`, a trailing `/`, or a machine root when absolute. Commands,
URLs, globs and branch names (`origin/main`) stay code, and so does a bare
drive or root (a drive letter and colon, `/`), which names no file. Markdown links and
terminal links use the looser `looksLikeWorkspacePath`. The link
(`WorkspacePathLink.tsx`) is selectable text: a drag, double-click or modified
click keeps the selection, and only a plain click opens Files
(`useSelectionSafeOpen.ts`); its file glyph turns into **Copy path** on hover.
iOS draws no inline-code file links; `workInlineCodeNamesWorkspacePath` mirrors
the rule only so thread-comment selections line up with desktop.
In a Work chat a file opens in the tools pane beside the chat; the CTO view is
drawn over the Work page with no such pane (`FilesPanelBesideChatContext`), so
there it opens in the Files tab.

### When a message cannot be drawn

Chat drawing errors stay in the smallest piece that broke
(`ChatRenderBoundary.tsx`). Work reopens the last chat, so one message that
throws would otherwise break Work on every launch. A markdown body that throws
shows its text unformatted (`MarkdownBody`, `ChatMarkdown`), and a transcript
row that throws shows its message text (`EventRow`). A chat pane that throws
shows a card in that pane (`AgentChatPane`, every host), so whatever the host
draws around the pane (the Work sidebar and session list) keeps working. Opening
another chat resets it. A failed lazy chunk load is not caught here; it goes up
to the page boundary, which reloads into the new build. Each layer reports once
per surface and throw site to Sentry, tagged
`boundary: chat_markdown | chat_row | chat_pane`, with the message kept out of
the fingerprint.

### Entities an agent's reply names

`shared/threadEntities.ts` turns names in a reply (lanes, chats, models,
permission modes, slash commands, PRs, commits, Linear keys, zoned timestamps,
line ranges) into pills. Only real things (a match in the chat machine's index);
inline code is the strong signal; prose matches only UUIDs, zoned timestamps,
`PR #123` and known Linear keys. iOS: `WorkThreadEntityRules.swift`.

### Settings and page chips

Agents run `daex settings find <words>` (from `shared/settingsManifest.ts`) and
write the printed link. `daex://settings/<id>` draws a `setting` chip labelled
with the manifest path; protected settings show a lock ("Only you can change
this"). A Computer page opens on the chat's machine unless `?machine=` is named.
`daex://open/<place>` draws a `place` chip (`shared/openPlaces.ts`).

### Chips are pointers, so pointers need hover cards

`ChipHoverCard.tsx` (a `pointer-events-none` tooltip portal, never stealing
focus), `chipMenu.ts`, `chipActions.ts`. Reads start when the card opens and
resolve on the **chat's** machine (lane ids are unique per machine). MCP
mentions attach no tools and grant nothing. `chipPreviewStore.ts` caches
previews keyed by URL plus project state key, so credential-read titles never
cross projects.

## Message list

`AgentChatMessageList` has its own virtualizer (see
[transcript-and-turns](transcript-and-turns.md#virtual-scrolling-and-message-list-layout)).

- User messages render in full; long markdown-like messages render as markdown.
  `metadata.hideFullPrompt` shows only `displayText`.
- A stalled Codex turn shows Wait / Nudge / Retry / Resume
  (`agentChat.recoverCodexTurn`).
- A fork's seeded history gets one divider (`computeForkHistoryDividerRowKey`).
- **Sticky bottom** survives streamed growth and late measurements
  (`commitPinnedScrollTop`). Plain scrolling commits no render.
- **Jump to latest** reads `N new · Jump to latest`.
- **Older history pages silently** (head sentinel ~two viewports out; retries
  at 800 / 2400 ms). The Work pane backfills idle pages for local chats only.
- **Scroll memory** per chat and per subagent transcript (module LRU of 32).
- `useStableIdentity` keeps derived maps and `groupedRowKeys` stable across
  deltas.

### Row identity stabilization

`events` is a new array each delta; `useStableIdentity(value, isSame)` returns
the previous reference when nothing changed, for `resolvedInputStates`,
`resolvedInputAnswers` and `groupedRowKeys` (which feeds every row's
`ResizeObserver`).

### Paced text reveal

**Off by default**: at the brain's 100 ms buffer, painting on arrival looks the
same and costs half the main-thread time ([macOS baseline](../../perf/macos-baseline.md)).
The streaming row still splits into memoized settled segments plus a re-parsed
tail (cut at the last blank line outside fences). Turn pacing on with a positive
`ade.textRevealHorizonMs` in `localStorage`. Rules: `textReveal.ts`,
`useRevealedText.ts`.

## Mermaid diagrams

A ` ```mermaid ` fence in an assistant reply draws as a diagram
(`components/shared/MermaidDiagram.tsx`, shared with PR and file markdown):
loaded lazily, `securityLevel: "strict"`, HTML labels off, cached per source and
theme. An open fence while streaming stays code. iOS shows code.

## Tasks section

Chat Info shows one Tasks section from `deriveChatTaskList()`
([One task list per chat](transcript-and-turns.md#one-task-list-per-chat)),
drawn by `ChatTaskListView`, always expanded.

## File changes panel

One `N tools · M files` line above the turn's time row. A turn with a
`turn_diff_summary` uses `ChatTurnFileChangesPanel` (This turn / Full thread,
diffs via `ade.agentChat.getTurnFileDiff`, revert); otherwise
`ChatTurnFilesChangedSummary` (from work-log entries, deduped by path). Never
both.

## Rewind files confirmation

Claude and Codex user messages offer undo when the provider can prove a target:
`rewindFiles({ dryRun: true })`, `rewindFilesPreview.ts` pairs files with turn
SHAs, the dialog shows per-file diffs, then `rewindFiles`. Codex also moves the
thread ([Codex rewind](agent-routing.md#codex-rewind-and-0145-readiness)). Diffs
and restores use the chat's `runtimePin`.

Where the agent cannot go back in its own conversation (Kimi's
and Antigravity's ACP servers), the rewind is files only (`rewindFilesOnly`):
DAEX restores the files from each turn's starting commit, the result carries
`filesOnly` and `conversationRollback: false`, and the dialog and the chat
notice both say the agent still remembers the later messages. Pi goes back in
its own session tree (`navigateTree`, the worker's `rewind`) and DAEX restores
the files.

## Chat Info and subagents panel

`ChatSubagentsPanel`: Codex goal, task list, subagents, background work and
Schedule in one scroller.

- Model chips from `subagentModelAttribution` (reported model, else parent's
  marked **inherited**). Inspecting a subagent locks the picker to its model.
- Spawned chats list via synthetic rows keyed `chat:<childSessionId>`;
  `filedSubagentsOf` (`chatSubagentRoster.ts`) adds chats filed under this one;
  a waiting child reads **needs you**.
- Schedule rows from `deriveScheduledWorkSnapshots()`; pause/play calls
  `agentChat.setScheduledWorkPaused`. The chat's event waits
  (`useChatEventWaits`, `ChatEventWaitRow.tsx`) are rows of the same section,
  which shows for waits alone too; a pause holds their
  wakes too, so Resume shows while paused. A failed wait
  stays for a day (on an older host, a day past its deadline). A parent turn
  ending never marks a background row stopped.
- Caps: Subagents 12 active, Background 8, Schedule 10, with **Show all** and a
  `Completed (N)` fold.
- Claude Workflow runs show a **Workflow activity** card; Codex parallel agents
  map their statuses into completed/failed/stopped.
- The actions badge shows proof count, else running subagents, else task
  progress. The drawer opens by itself once per chat, and only for a first
  action that started while the chat was on screen in a visible window
  (`chatActionsAutoOpen.ts`): past work read from history never opens it. It
  waits until the chat's history is read, then takes the first event held of an
  action as its start (a schedule: its start in the chat's own list). For a chat on another
  computer the times are compared on that computer's clock (`hostClock.ts`).
  Closing the drawer by hand also spends the one auto-open.

## Chat Actions and Sources

`ChatActionsDrawerPanel` is one scroll of sections, each only when it has
content: progress (goal, tasks, subagents, background), proof, Droid mission,
sources (`ChatSourcesPanel`, see
[Sources](transcript-and-turns.md#sources)). No section has its own border or
scroller.

**Handoff** is on the session card's context menu (Lifecycle → **Hand off…**):

- **Local handoff** (`ChatHandoffDialogs.tsx`): fork or brief, lane, note.
- **Another machine** (`CrossMachineHandoffModal`): destination, brief/fork,
  preview, then `startCrossMachineHandoff`, run by the source chat's brain;
  every call uses the chat's `runtimePin`. See
  [Cross-machine session handoff](../sync-and-multi-device/cross-machine-session-handoff.md).
- **Auto handoff…** (`AutoHandoffModal`).

## Terminal drawer

`ChatTerminalDrawer`: untracked shell PTYs in the chat's lane, pinned to the
chat's machine. Chat-owned terminals created elsewhere (an agent's App Control
launch) are deduped into it (`revealCreatedTerminal`). Removing the last tab
closes the drawer.

## Pending input card

The question surface is in the composer (`AskQuestionComposer`); the transcript
keeps `OpenQuestionReceipt` / `AnsweredQuestionReceipt`. The pane draws
`resolvedPendingInputsBySession[sessionId][0]`, reconciled with the summary's
`pendingInputItemId` (an asker can outlive its turn).

### Answer semantics

`shared/pendingInputAnswers.ts` (iOS mirrors):

1. Selection and note both travel; typing never deselects.
2. The Send label is the payload receipt (`Send`, `Send with note`, `Send 3 picks`, …).
3. Multi-question Send needs every answer, except a lone typed reply
   (`isLoneTypedReply`), which marks the rest
   `QUESTION_SKIPPED_FOR_REPLY_ANSWER`.

- Decline sends `QUESTION_DECLINED_MODEL_MESSAGE` (stop and ask in plain text)
  for Claude, DAEX `ask_user`, Codex. Copilot's `ask_user` answer
  has no refusal field, so DAEX sends that text as the answer
  (`copilotUserInputReply`), never an empty one; Pi sends
  `QUESTION_UNANSWERED_MODEL_MESSAGE`; a live Codex question gets
  `LIVE_QUESTION_DECLINED_MODEL_MESSAGE`.
- A typed reply with no pick is marked as talking back (`answersForModel`), so
  the model answers it instead of re-asking.
- Droid takes one string (`flattenAnswerForSingleStringProvider`).

### Card behaviour

Select marks, `Next`/`Enter` advances, hover changes nothing, only the option
list scrolls, minimize (`⌄`) is not decline (`×`). Keys: `1-9` pick, `↵`,
`←→`, `esc` declines. The first `esc` in an answer field only leaves the field
(declining clears the draft); `esc` again declines. The free-text answer **is** the composer's editor (chips,
paste and attachments work); secret answers use a masked input. A message you had
started is set aside until the question closes. Reopening a chat keeps both: the
composer waits for the chat to load (`pendingInputLoading`) before it decides that
no question is open. Responses go through `ade.agentChat.respondToInput`.

### What an answer shows

Providers differ in what they can say about a choice, so the card reads it from
what was sent (`shared/questionOptions.ts`, `toolLogos.json`; iOS
`WorkQuestionOptions.swift`, which bundles the same `toolLogos.json`). The
`value` sent back is never changed.

- **Layout** (`answerLayout`): up to three choices with a `preview` are pictures
  side by side, with their words under them. Past that (past two in a narrow
  desktop card) the choices fold into a list, a line each with a **View**
  button, and one picture shows at a time: beside the list on a wide desktop
  card, which keeps its size as you look around, else up close. A choice with a
  description is a tile; short words alone are reply bubbles, on one row with
  the field.
- **Picture** (`readOptionPicture`): HTML (named by `previewFormat`, or sniffed,
  since Claude names none) is a still page, scaled to its place; a fenced block
  is code in its colors; box lines and `+--` are a sketch with its columns kept;
  the rest is Markdown (most agents send that), told from a sketch by its
  headings, lists and tables. **View** opens it up close, where its words can be
  read out and, on desktop, selected. A preview keeps its own keys: Enter on a
  link there never sends, Escape only leaves it, and the numbers still pick.
- **A page is inert:** no script, no network (a policy ahead of the agent's own
  markup), no link to follow. Desktop: a sandboxed frame without
  `allow-scripts`. iPhone: a web view with page scripts off that refuses every
  navigation after its own first load.
- **The real thing it names:** a color code becomes a swatch, a model or its
  maker that provider's logo, a known tool its own logo. Nothing is guessed.
  Where every choice is something to do (Delete, Keep, Retry), each wears its
  action's icon.
- **On the iPhone** a tap on one answer sends it, except where there is more to
  do first: several questions or picks, a preview to look at, or a choice that
  deletes. There a tap marks and **Send** sends, as always on desktop.
- **"(Recommended)"** in a label (Claude, Codex, Antigravity) is read into
  `recommended` and shown as "Claude's pick".

An older iPhone shows an HTML `preview` as its source, behind the arrow that
opens it.

**MCP elicitations:** one card for every provider (`mcpElicitation.ts`
`buildMcpElicitationCard`): Claude `onElicitation`, Codex
`mcpServer/elicitation/request`, Copilot `onElicitationRequest` and ACP `elicitation/create`, plus Grok Build's own
`_x.ai/ask_user_question` (`grokAskUserQuestion.ts`: each question a form field
`qN` with a folded `qN_other`, answered back as `{ outcome: "accepted", answers:
{ [question]: label | labels } }` or `skip_interview`). Form schemas become paged questions; URL mode shows
**Open authorization** with Allow once / Deny (Always allow only when Codex's
`_meta.persist` offers a scope). A server's own choices are its form's enum
field, shown under the server's labels and sent back as picked, so "Always
allow for this file" is the server's own persistent grant. A form is never
answered for the person, full-auto included; an automation run with nobody
behind it declines it like any card.

### Private secret card

In the composer, **Add secret** checks the name again on the computer saving
the secret. **Save** can only create a new entry. For a name already in use,
**Use existing** inserts just the name into the draft. **Replace value** needs
an explicit click. If the computer cannot check the name, retry the check or
choose **Save or replace** to allow an overwrite.

Agents never ask for a secret in chat. `daex secrets request NAME --reason "…"
[--generate] [--timeout 30m]` (`project_secret.request`) shows a card with a
password field; the value saves to the project's secrets and the agent sees only
the name.

- Optional **Temporary private file** delivery (`--delivery file`): written on
  the chat's machine under `<ADE_HOME>/secrets/temp-files/` (owner-only), TTL ≤
  24 h, swept on start (`secretTempFiles.ts`).
- Mechanism: a pending-input question marked
  `providerMetadata.projectSecretRequest`; the value is an `isSecret` answer
  the transcript drops. `requestProjectSecretFromUser` saves in `beforeAccept`,
  so a failed save keeps the card open.
- User-only (`isUserOnlyConsentCard`). An orphaned card saves nothing.

### Connect card

`daex integrations connect <provider> --reason "…"`
(`integration_connect.request`) for GitHub, Linear, Jira or App Store Connect
([app-store-connect.md](../onboarding-and-settings/app-store-connect.md)). Methods in
`shared/integrationConnect.ts`; browser sign-in in the desktop app, also for a
chat on another computer, and in DAEX Web (`linearBrowserSignInAvailable`).

The card wears the integration's color (`.ade-icc-connect`, `promptCard.css`).
While a sign-in runs it shows only that: what to do on the page, GitHub's code,
**Open again**, **Copy link** (not for Linear in DAEX Web, whose answer comes
back to the same browser) and **Cancel**; Escape cancels first, then says not now.
A sign-in that ends never takes the focus from another part of the app. The last
line says where the credential goes: the host's `savedNote` when it stays on one
computer, else `savedWhere`.

Apple ID sign-in runs on the
computer in front of the person and saves to the account, so a chat on another
computer offers it when both have the same account (`signInAccount`); that
computer then reads the account again for up to 10 s before it answers. Local
asc login only when the chat runs on the computer in front of the person. Keys are verified
with the provider first (`integrationConnectAdapters.ts`) and saved in
`beforeAccept` (`requestIntegrationConnect`). User-only. `daex integrations
status` lists connections, never credentials. The iPhone shows the reason and the
key form for every provider, and for Linear also **Sign in with Linear**
(`WorkLinearConnectCard`) when the chat's computer can take a phone sign-in.

### Approval vs question

`approval_request.kind` names the shape; optional `requestKind:
PendingInputKind` names what is asked (absent = approval). Readers use
`isQuestionKind(requestKind)`, including the push publisher
(`waiting_for_input` vs `waiting_for_approval`; see
[push notifications](../sync-and-multi-device/push-notifications.md)).

### Subagent cards

A subagent inside the chat's provider session (Claude background agent, Codex
`spawn_agent` child, OpenCode child, Muse subagent) asks through the **parent**
chat, with the parent's pin. DAEX child chats keep their own cards.

- `subagent: { key, name }` names the card ("`<name>` asks"). Copilot,
  Droid and ACP carry no matchable id, so their cards stay unnamed.
- `PendingInputStack` lists several open cards; Chat Info marks the subagent
  **needs you**.
- In iPhone Work, **Accept all** approves each eligible pending request once.
  It appears on the first request when that request and at least one other
  offer a plain one-time Allow. Links, person-only requests, mirrored child
  cards and requests with only special or lasting choices stay separate.
  New arrivals stay out of the batch. DAEX skips changed, answered or expired
  requests and stops on an answer error.
- **Lasting permission is a separate choice on an individual card.**
  For Codex and OpenCode DAEX remembers exact
  grants per chat (`sessionApprovalGrants.ts`) and answers matches itself.
  Claude, Pi remember a shell call by its exact command and any
  other tool by name (`toolSessionApprovalKey`); their button says so ("Allow
  this command for this chat", "Allow `<tool>` for this chat"). For an ACP agent
  that offers only a one-time allow (Antigravity), DAEX remembers the exact call
  (`acpSessionGrantFor`); the button is missing when neither can remember it.
- A subagent ending closes its cards; an answer after a restart is not sent but
  held in a `subagent_answer_unsent` notice.

### Cross-surface parity

`PendingInputRequest` (`shared/types/chat.ts`) is the one contract; labels in
`shared/pendingInputLabels.ts` (mirrored in Swift). iOS shows one strip above
the composer ("Request 1 of N"), removes answers optimistically, and keeps
drafts and question picks (never `isSecret` answers) in App Group defaults.

### Per-runtime question richness (ceilings)

| Runtime | Fields filled |
|---|---|
| Claude | Full (`AskUserQuestion`: header, description, preview, recommended, multiSelect). DAEX asks for HTML previews (`toolConfig.askUserQuestion.previewFormat`). |
| Codex | `requestUserInput`: header, description, freeform, secret. Its live question (`isBlocking: false`, non-blocking) has a title and plain string choices only, never a picture. |
| OpenCode | header, multiSelect, freeform, description, placeholder. |
| Copilot | Questions and elicitation via the question card. |
| Pi | DAEX `ask_user` (question, header, choices with description, preview, recommended). |
| Droid | header and string options only. |

## Presentation profiles

`ChatSurfacePresentation` (`shared/types/chat.ts`): `mode` (`standard` |
`resolver`), `profile` (`standard` | `persistent_identity`), text overrides,
`accentColor`, `chips`. CTO and resolver surfaces use `persistent_identity`.

### Resolving the accent for the chat on screen

`chatAccentForRenderedChat()` (`chatSurfaceTheme.ts`), synchronous, best
evidence first: `sessionProvider`, `lockSessionProvider`, `modelFamily`,
`modelColor`, `NEUTRAL_CHAT_ACCENT`. **The caller owns staleness**: pass `null`
for anything not true this frame. Model inputs are withheld unless
`composerModelDescribesRenderedChat`, because the pane is not remounted on a
switch. `providerFromChatToolType` is the inverse of `chatToolTypeForProvider`
(`renderer/lib/sessions.ts`).

## State derivation helpers

- `pendingInput.ts`: `derivePendingInputRequests` deletes a card only on
  `pending_input_resolved` (a `done` only marks it swept);
  `resolvePendingInputs(derived, summary)` keeps a swept card the summary still
  names. Renderers never fold the summary in themselves.
- `chatTranscriptRows.ts`, `shared/chatTaskList.ts`, `chatExecutionSummary.ts`,
  `chatToolAppearance.tsx`.

## Cloud agents (Devin Cloud)

A **cloud lane** keeps a local worktree as a mirror while its chats run on the
cloud's VM. These are third-party clouds, separate from DAEX Cloud.

- Tag `ade:cloud:devin` (`shared/cloudLanes.ts`) marks the
  lane. One running cloud chat per lane.
- Devin has no branch field, so `buildDevinCloudBranchPin` puts a checkout
  instruction in the first turn. After each turn `syncCloudLaneMirror`
  fast-forwards a clean mirror.
- **Transport:** Devin Cloud uses `devin acp --cloud`
  (`acpDialects/devinCloud.ts`, CLI login); the directory
  (`devinCloudDirectory.ts`) lists, cancels and archives.
- `cloudAgentsService.ts` backs the `ai` actions `listCloudAgents`,
  `openCloudAgent`, `stopCloudAgent`, `archiveCloudAgent`, `launchCloudAgent`
  (IPC, `window.ade.cloudAgents.*`, sync commands).
- Panels in `renderer/components/app/cloudAgents/`.
- A Devin Cloud shell is `devin ssh <id>`. Machine-bound tools are off in cloud lanes (`CLOUD_MACHINE_TOOLS`).
  a Devin Cloud chat's model is fixed.

## Browser dock context

The Browser dock strips URL credentials, sensitive query values and fragments
from page context, and adds the current tab to ordinary sends while showing
only the user's text.
