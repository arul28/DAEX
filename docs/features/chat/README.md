# Chat

Agent Chat is DAEX's interactive AI coding surface. Each chat binds a lane (git
worktree + branch), a provider runtime and a transcript into a persistent
`AgentChatSession`, with lane and session tracking, tool approvals, identity
continuity and handoff on top. DAEX runs 13 providers (Claude, Codex, Cursor,
Droid, OpenCode, Pi, Muse, Qwen, Kimi, Grok, GitHub Copilot, Devin,
Antigravity; `AgentChatProvider` in `apps/desktop/src/shared/types/chat.ts`),
each as a **chat** (DAEX drives an SDK or protocol) and as a **CLI** in a DAEX
terminal. The CLI is `daex` (`ade` still works). Paths written `<ADE_HOME>` mean the DAEX home folder (`~/.ade` by default), named `ADE_HOME` for historical reasons.

Detail docs: [agent routing](agent-routing.md) (providers, models, permissions),
[composer and UI](composer-and-ui.md), [transcript and turns](transcript-and-turns.md),
[tool system](tool-system.md), [drafts and scheduled send](drafts-and-scheduled-send.md),
[quick slots](quick-slots.md), and per-provider docs for
[OpenCode](opencode-integration.md), [Copilot](copilot-sdk-provider.md),
[ACP providers](acp-providers-spec.md) and [Antigravity](antigravity-provider.md).
The card a provider raises when the agent needs the person (approve, answer,
link, plan) follows [agent cards](agent-cards.md), the shared contract and
label table for desktop and iPhone. Which provider option an answer sends, and
what full access answers on its own, is one shared chooser
(`shared/providerOptionChooser.ts`, see
[agent cards](agent-cards.md#which-option-an-answer-sends-sharedprovideroptionchooserts)).

## Source file map

Paths are under `apps/desktop/src/` unless they start with `apps/`. Per-provider
files are listed in the provider docs; renderer chat files in
[composer and UI](composer-and-ui.md#source-file-map).

| Path | Role |
|---|---|
| `main/services/chat/sessionConnectionAdmission.ts`, `trackedCliSelection.ts` | [API connections](agent-routing.md#api-connections), new-session switches and saved key revisions. |
| `main/services/chat/agentChatService.ts` | The chat service: sessions, runtimes for every provider, turns, steers, pending input, handoff, persistence, scheduled work, spawns. Very large; search by symbol. |
| `shared/types/chat.ts` | All chat types and many single-sourced tables (`ACTIVE_TURN_DISPATCH_MODES`, stop support, notice copy). |
| `shared/ipc.ts`, `main/services/ipc/registerIpc.ts`, `preload/preload.ts` | `ade.agentChat.*` channels, arg validation, the renderer API (pinned calls). |
| `apps/ade-cli/src/adeRpcServer.ts` | Agent-facing RPC: action policy, `runtimeActor` stamping, standalone-chat restrictions. |
| `main/services/adeActions/registry.ts`, `actionPolicy.ts` | `chat.*` runtime actions and their remote/agent access. |
| `main/services/chat/chatRuntimeBudget.ts`, `chatRuntimeOwnership.ts` | Warm-runtime budget; DAEX-home ownership stamp (one brain per chat). |
| `main/services/chat/chatLaunchService.ts`, `chatLaunchArgs.ts`, `chatLaunchRecords.ts`, `chatLaunchDelivery.ts`, `shared/types/chatLaunch.ts`, `shared/chatLaunch.ts` | Brain-owned new-lane launches. |
| `main/services/chat/chatLaunchDefaults.ts`, `renderer/components/chat/accountLaunchDefaults.ts` | Launch defaults per machine and per account. |
| `renderer/components/chat/useAdeCloudDraft.ts`, `AdeCloudComposerParts.tsx`, `renderer/state/cloudAccess.ts` | Run on DAEX Cloud from the composer. |
| `renderer/state/adeCloudChatQueue.ts`, `renderer/state/cloudSavedChats.ts`, `renderer/state/cloudTranscriptDiskCache.ts`, `renderer/state/cloudTranscriptPrefetch.ts` | The account's message queue, saved-copy reader, and bounded persistent transcript cache for an asleep or remote DAEX Cloud chat. |
| `main/services/chat/sideChatService.ts`, `shared/sideChat.ts`, `sideChatClaudeCut.ts`, `piForkCut.ts` | Side chats (`/side`). |
| `main/services/chat/chatProviderFork.ts`, `crossMachineForkTransport.ts`, `codexEphemeralFork.ts`, `shared/crossMachineHandoff.ts` | Native forks and cross-machine fork transport. |
| `main/services/chat/deletedChats.ts`, `deletedChatFiles.ts`, `deletedChatLocator.ts`, `cliSessionLifecycle.ts`, `cliCrossMachineMove.ts` | Recently deleted chats (DAEX's kept copy under `.ade/cache/deleted-chats/<id>/` for 30 days; where the agent's copy is); tracked agent CLI lifecycle and moves. |
| `shared/providerCapabilities.ts`, `shared/providerCapabilityTables.ts`, `shared/providerSupport.ts` | [Provider capability profiles](#provider-capability-profiles): one profile per provider and surface, the tables read from it, and the support levels. |
| `shared/chatGoals.ts`, `main/services/chat/chatGoalTracker.ts`, `renderer/components/chat/GoalCard.tsx`, `main/services/pty/cliGoalTracker.ts` | [Goals](#goals): the record and its event folding, DAEX's own record for providers that keep none, the card, a Claude terminal's `/goal`. |
| `main/services/chat/gitFileRewindPlan.ts`, `rewindPointMatch.ts` | File rewind: what DAEX's Git restore may put back for a message; matching an agent's own rewind points to the chat's messages. |
| `main/services/chat/generatedMediaWatcher.ts`, `shared/generatedMedia.ts`, `renderer/components/chat/GeneratedMediaCard.tsx` | [Generated media](#generated-media). |
| `shared/chatSessionRuntimeProjection.ts`, `shared/titleDelimiters.ts` | The Work-row fields a chat's live state decides; the one cleanup for every chat and CLI title. |
| `main/services/chat/agentCliWakes.ts`, `agentCliTyping.ts`, `main/services/pty/cliStatusInspector.ts` | Wakes and typed text for tracked agent CLIs; idle-terminal check. |
| `main/services/chat/spawnMissionOwnership.ts`, `parentWakeBatcher.ts`, `missedLeadReports.ts`, `childReportText.ts`, `childAncestry.ts`, `spawnFailureDiagnostics.ts`, `shared/sessionSpawnNesting.ts`, `renderer/components/chat/SpawnWakeDivider.tsx` | Spawns: who a child works for, parent wakes, child reports, failed-turn quota/auth diagnostics, grouped wake dividers, orphaned children, Work filing. |
| `shared/lead.ts`, `shared/leadOperationalState.ts`, `main/services/chat/leadPrompt.ts`, `main/services/chat/leadAvatarGenerator.ts`, `renderer/components/leads/`, `apps/ios/ADE/Views/Work/WorkLeadsShelf.swift`, `apps/ios/ADE/Views/Work/LeadAvatarView.swift`, `apps/ios/ADE/Views/Work/LeadAvatarCatalog.swift`, `apps/ios/ADE/Views/Work/SvgPathParser.swift` | [DAEX Leads](#daex-leads): full-power coordinating Work chats with `open-bot-avatar` identity (45 curated Jev-matched presets + official-prompt custom regeneration), shared operational state (`leadOperationalState.ts`), Lead-tinted `ThinkingIndicator` (`DaexActivityGlyph`) during own turns + gentle bouncing Lead avatar when helpers work, tucked managed lanes in Chat Actions → Managing, Scout-style `daex chat no-reply` silent wakes, anti-splice report queuing, Grokbot-clean transcripts + bottom status line, mirrored child cards, zero-wake Delete Lead cleanup, and graduation to permanent Scouts. |
| `main/services/chat/chatScheduledWorkScheduler.ts`, `timersStartedHere.ts`, `claudeCliScheduledWork.ts`, `shared/chatScheduledWork.ts` | Durable scheduled work for chats and tracked Claude CLIs. |
| `main/services/chat/chatAutoResumeCoordinator.ts`, `shared/chatAutoResume.ts` | Auto-resume after a usage limit. |
| `main/services/chat/chatStorageWait.ts`, `storageEventGate.ts`, `chatTurnEndTrace.ts` | [A project drive that does not answer](#a-project-drive-that-does-not-answer): messages that wait, a running agent's events that wait, work owed to the drive, the card; what the transcript already says about a failed dispatch's turn. |
| `main/services/chat/chatFallbackChainEngine.ts`, `shared/chatFallbackChain.ts`, `renderer/components/chat/fallbackChain/` | [Fallback chain per chat](#fallback-chain-per-chat): moves, returns, get/set; the chain's rules; the editor and the composer mark. |
| `main/services/chat/chatWaitRegistry.ts`, `chatWebhookRegistry.ts` | Event-driven waits; chat webhooks. |
| `shared/types/teamBoard.ts`, `main/services/chat/teamBoard/`, `main/services/chat/acpHost/acpDialects/antigravitySwarmBoard.ts`, `renderer/components/chat/teamBoard/`, `apps/ios/ADE/Views/Work/WorkTeamBoardView.swift` | The team board (`chat.getTeamBoard`): an Antigravity `/swarm` or a Claude agent team, read-only, over the transcript and on iPhone ([Antigravity provider](antigravity-provider.md#swarm-team-board)). |
| `main/services/chat/draftService.ts`, `draftDelivery.ts`, `draftScheduler.ts` | Drafts and scheduled sends ([doc](drafts-and-scheduled-send.md)). |
| `main/services/chat/sessionNaming.ts`, `sessionMetadataService.ts`, `selfHostedModel.ts` | Titles, lane names, status lines; no automatic call on a self-hosted model. |
| `main/services/chat/chatMentionService.ts`, `shared/chatMentions.ts`, `shared/chips.ts` | `@` mentions and chips. |
| `main/services/chat/slashCommandPromptExpansion.ts`, `markdownSlashCommandDiscovery.ts`, `claudeSlashCommandDiscovery.ts`, `cursorSlashCommandDiscovery.ts`, `opencodeSlashCommandDiscovery.ts` | Slash command discovery and the one pre-expansion path. |
| `shared/mcpRegistry.ts`, `main/services/chat/mcpRegistryLaunch.ts`, `shared/callerMcpServers.ts` | The MCP registry; caller-injected MCP and per-provider support. |
| `shared/mcpApp.ts`, `main/services/chat/mcpAppHost.ts`, `mcpAppGrants.ts`, `mcpAppStore.ts`, `renderer/components/chat/McpAppFrame.tsx` | MCP Apps. |
| `shared/chatScene*.ts`, `shared/scene*.ts`, `renderer/components/chat/SceneFrame.tsx`, `main/services/scenes/*` | Scenes (agent-drawn UI) and their stills and previews. |
| `shared/claudePluginUi.ts`, `main/services/chat/claudePluginUiService.ts` | Claude mod UI for plugins. |
| `main/services/chat/piSdkUiBridge.ts`, `piSdkEventMapper.ts` | Pi UI bridge (`ask_user`, extensions). |
| `main/services/chat/externalChatHistoryImport.ts` | Import of external Claude and Codex chats. |
| `main/services/chat/chatTranscriptEntries.ts`, `chatTranscriptHistoryPager.ts`, `chatTextBatching.ts`, `shared/chatEventCompaction.ts`, `shared/markdownUnclosedCode.ts` | Transcript text, paging, batching, compaction, mid-code-span boundary detection ([transcript doc](transcript-and-turns.md)). |
| `main/services/chat/runtimeEvents.ts`, `contextCompactionEmitter.ts`, `turnDiffSummary.ts`, `turnFileDiff.ts` | Canonical events, compaction events, turn diffs. |
| `main/services/chat/pendingInputRecovery.ts`, `shared/pendingInputRequest.ts`, `sessionApprovalGrants.ts`, `mcpElicitation.ts`, `codexMcpToolApproval.ts` | Pending input after restart, untyped reader, session grants, the shared MCP elicitation card, Codex's MCP tool approval. |
| `shared/providerOptionChooser.ts` | The one decision → provider option chooser (every provider's options as four kinds) and the full-access allow pick. |
| `main/services/chat/turnEndQuestionCheck.ts`, `turnEndAsk.ts`, `awaitingOwnWorkTracker.ts`, `statusLineStaleCheck.ts`, `settleNudgeSweep.ts` | Jev checks on chats. |
| `main/services/jev/*`, `shared/jevSettings.ts` | Jev decisions. |
| `main/services/chat/nextPromptSuggestion.ts` | Next-prompt suggestions. |
| `main/services/chat/hostSleepChipTracker.ts`, `shared/hostSleepNotice.ts` | "Paused — computer asleep". |
| `main/services/runtime/brainUnplannedRestart.ts`, `liveTurnProjects.ts`, `renderer/components/app/BrainRestartNotice.tsx` | Continuing chats after an unplanned brain restart. |
| `main/services/chat/providerThreadMove.ts`, `providerResumeClassifier.ts`, `continuityConversation.ts` | Moving a thread between accounts; resume failure classes; continuity summaries. |
| `main/services/chat/claudeInputPump.ts`, `buildClaudeV2Message.ts`, `claudeSdkCompat.ts`, `claudeSubprocessReaper.ts`, `claudeMcpConfigFile.ts`, `claudeOutputStyles.ts`, `claudeMachineLaunch.ts` | Claude runtime pieces; this machine's Claude settings applied at each launch. |
| `main/services/chat/codexAppServerPool.ts`, `codexPlanHandoff.ts`, `codexErrorPresentation.ts`, `codexThreadSample.ts`, `shared/codexAutoReview.ts`, `main/services/net/hostLookupDiagnosis.ts` | Codex runtime pieces; Codex's auto-review cards and "Approve anyway"; the "can't look up chatgpt.com" diagnosis. |
| `main/services/chat/droidLoopScheduledWork.ts`, `shared/copilotAutoTier.ts`, `shared/copilotShellAuth.ts`, `renderer/components/chat/CopilotShellAuthCard.tsx` | Droid's loops mirrored into DAEX's scheduler; Copilot Auto profiles; Copilot shell password prompts. |
| `main/services/chat/cursorSdk*.ts`, `cursorCloud*.ts`, `cloudAgentsService.ts` | Cursor adapter, Cursor Cloud, cloud agents. |
| `main/services/chat/cursorResumableTurn.ts` | The interrupted Cursor turn `resume_turn` can continue, and when a failure offers it. |
| `main/services/chat/droidSdk*.ts`, `piSdk*.ts`, `piSession*.ts`, `copilotSdk*.ts`, `acpHost/`, `main/services/opencode/*` | Other provider adapters (see provider docs). |
| `main/services/chat/museSdkHost.ts`, `museSdkEventMapper.ts` | Muse adapter. Chat renames reach Muse only when the host grants `sessionRename` (Windows hosts do not). The mapper tells narration from the answer by `messagePhase` and shows Muse's settled-only kinds (`systemNotice`, `earlierHistory`, `backgroundTerminalCompletion`) as quiet notices or as updates to the row they belong to. |
| `main/services/chat/sdkWorkerProcess.ts`, `workerAttachmentImages.ts`, `workerAttachmentDocuments.ts`, `main/services/shared/processOrphans.ts` | Forked SDK workers, worker image and PDF IPC, orphan sweeps. |
| `main/services/ai/pinnedProviderTools.ts`, `shared/pinnedToolSpawnEnv.ts`, `main/services/ai/providerFallForward.ts` | Pinned provider binaries and fall-forward. |
| `main/services/chat/providerInlineImage.ts`, `attachmentInlineGuard.ts`, `clipboardImageEncoding.ts`, `claudeInlineDocument.ts`, `shared/chatAttachmentStagingFs.ts` | Attachment fitting and staging. |
| `shared/attachmentMedia.ts`, `main/services/chat/attachmentMediaRouting.ts`, `renderer/components/chat/MediaAttachmentTile.tsx`, `mediaAttachmentThumbnails.ts`, `chatAttachmentTileParts.tsx` | Audio, video and PDF attachments: kind and type, inline-or-path routing per provider, composer tiles (see [Audio, video and PDF attachments](#audio-video-and-pdf-attachments)). |
| `main/services/builtInBrowser/*`, `shared/types/builtInBrowser.ts`, `renderer/components/browser/*`, `renderer/components/chat/ChatBuiltInBrowserPanel.tsx` | The DAEX browser (Work tool and Browser top tab). |
| `main/services/devServers/*`, `renderer/lib/laneDevServers.ts` | Dev-server discovery and stop. |
| `renderer/components/work/WorkLiveCornerCard.tsx`, `renderer/components/terminals/useNativeToolSessions.ts` | Corner card and native tool feeds. |
| `renderer/components/chat/ChatFindLayer.tsx`, `renderer/lib/findScope.ts` | Find in a chat (⌘F). |
| `shared/threadComments.ts`, `main/services/chat/threadCommentService.ts`, `renderer/components/chat/threadComments*.ts` | Thread comments and Add-to-chat quotes (see [Thread comments](#thread-comments)). |
| `shared/messageAuthor.ts`, `main/services/chat/laneShareMoveChat.ts` | Lane sharing message authors and moves. |
| `shared/types/personalChats.ts`, `packages/sdk/` | Personal chats contract; the embeddable SDK. |
| `main/services/ai/tools/` | DAEX tools ([tool system](tool-system.md)). |
| `shared/chatStopModes.ts`, `shared/steerOrder.ts` | Stop modes; queue reordering. |
| `shared/chatErrorPresentation.ts`, `shared/providerAccountRefusal.ts` | Failed-turn copy; provider account refusal verdict. |

## DAEX Leads

A **DAEX Lead** is a full-power coordinating Work chat (`terminal_sessions.lead_json`,
host-authoritative over cr-sqlite CRR, mirrored in `DatabaseBootstrap.sql` and
`rosterBuilder.ts`). Unlike a permanent Scout/CTO, a Lead keeps raw model/provider
capabilities with no 55% thread wipes, no repo-write lockout, and no 30-wake cap.

- **Top shelf, Start pill & child encapsulation:** Non-archived Leads appear
  in the Work sidebar's top **Leads** shelf (`WorkLeadsShelf`) as unboxed floating
  `open-bot-avatar` characters (default `"fluffy"` finish, pointer-following when visible,
  calm orbital ribbon glide while generating, reactive `blocked` / `working` / `waiting` /
  happy-`idle` states; native SwiftUI `Canvas` + `SvgPathParser` on iOS). A ring turns round an
  avatar only while it is generated; a tile's corner mark uses the Work status icons, with the
  active crew count inside the working one. The new-chat
  start switch offers **Chat · CLI · Lead** (`StartModeSwitch`), adapting the Lead pill's
  avatar live via `matchLeadPresetLocally` + Jev (`lead_avatar`) across 45 validated presets
  (`LEAD_AVATAR_CATALOG`). Cross-lane managed subagents (`spawnKind: "subagent"`) fold out
  of the sidebar into **Chat Actions → Managing** (`sessionSpawnNesting.ts` /
  `WorkSpawnNesting.swift`); search still surfaces hidden children.
- **Never settled, never snoozed:** A person archives or deletes a Lead when it is done. Every
  write refuses it (`settleOne`, `setSettleOverride`, `snoozeSession` in `sessionService.ts`,
  abort reason `lead`), and the menus, the board's Done column, the nudge and the merge
  follow-up (`prMergeAutoSettlementService.ts`) leave it out. `setLead` takes a settle or a
  snooze off the chat it promotes, also one still in its window; `reopenSettledLeads` does so
  at startup for older Leads that live on this computer now, not one that moved away. Readers ignore both on a Lead
  (`withoutLeadSettleAndSnooze`, `canonicalStateFromSummary`, `isSessionSnoozed`), as an older
  computer may still send them. The account server refuses both for a saved Lead
  (`lead_stays_open`, `/settle` and `/edits`) and tells no app of an old mark. The hourly lane
  clean-up keeps a lane with an open Lead (`laneLifecycleScan.ts`). Its crew settles by the usual rules.
- **Clean Lead feed & bottom working indicator:** a Lead's thread shows the
  conversation (`leadTranscriptRows`): the person's messages, the Lead's first words after
  each, its answers (a longer text, or the last one of a turn), questions, errors, problems,
  images and proof. Steps, thoughts, short lines about the next step, CI, pull request and
  lane cards, child reports and quiet wakes are hidden in every turn. **Show
  every step** in the chat's menu brings them back. While the provider compacts context,
  the Lead's working line says **Compacting** in either view. A request for input takes
  priority. The transcript keeps the completed reduction or failure and retry. The sponsored line sits last, under the
  The header shows only avatar + title; operational state is derived once in
  `shared/leadOperationalState.ts` and shared by the sidebar shelf, tooltips, thread status
  line (`LeadWorkingFooter`), web client, and iOS. During a Lead's own turn (including
  `Compacting`), the status line reuses DAEX's shared `ThinkingIndicator` (`DaexActivityGlyph`
  tinted in the Lead's contrast-safe color, neutral label/sheen, steady 300ms/1000ms hold),
  with live elapsed time, optional `· N helpers` / `· N failed` indicators, and expandable
  tool details on click. When the Lead is idle while helpers actively work, the filled Lead
  avatar stays visible (no outline tracing, gentle `working` pose) beside a single steady
  aggregate (`4 agents working · 2 testing, 1 editing, 1 reviewing`, or `<Name> · <activity>`
  for one) with waiting counts separated (`· M waiting`) and stepped opacity dots (still under
  reduced motion). Pure passive waiting (PR watches, scheduled checks with purpose + next time
  like `Checking Apple review at 1:32 PM`, or running monitors) renders a quiet static icon with
  no busy animation; a truly idle Lead removes the status line completely. A helper's
  failure is history once the Lead has moved on: it began a later turn, finished one cleanly, or
  started another helper of its own more than two minutes after (`failuresSettledMs`, iOS
  `workLeadFailuresSettledAt`). It then leaves the status line and sits under **Done** in the
  chat's info; a failure during the current turn stays red. A helper that needs you takes two
  lines: its name with the counts, then what it asks. On iPhone the status line has no box and
  shares one row with a single floating pill; with more pills, or at accessibility text sizes,
  it sits above them.
  Delete Lead (`resolveLeadSourcesForDelete`) strictly verifies the Lead's own computer while
  degrading unrelated unreachable/unavailable non-owner Cloud boxes to `off` without waking them.
- **What it says at rest:** `leadRestLine` (`shared/leadRestLine.ts`) is read when the row is saved or uploaded, not when
  the Lead last wrote: "Needs you", "Waiting for N threads", what it waits for, or "Done" without a note. It is saved in
  its own field (`restLine`) beside the Lead's own words (`statusNote`), which a restore gives back unchanged. Only the
  client joins them to show (`leadLineAtRest`): the rest line, else the whole note told as the past ("Asleep. Last note:
  Tests in flight: 3 passed"). DAEX never guesses what a note means.
- **Deterministic `Needs you` bubbling:** A blocking pending-input card of a chat in the
  crew shows once, in the composer queue of the **nearest Lead above it** (`routeChildCard`,
  `scoutMirroredChildCards.ts`): a subagent or a peer nobody took over, at any depth and
  on any computer. The chats between show no copy; a chat with a parent on another
  computer passes the card on (`child_card:<that chat>:child_card:…`). An answer in any
  place closes it everywhere. It moves when a parent, the spawn type or a Lead changes
  (`moveChildCards`), and closes when its chat is deleted or its cloud computer is gone
  (`closeCardsOfLostChild`). When the project of a chat between is closed, the card is passed
  on as it opens (`passOnWaitingChildCards`), and a card that ends meanwhile closes at the
  Lead without it (`closePassedOnCard`). A scout has only its own subagents' cards. A crew chat that
  waits with no card there gets one line above the composer with its agent's words
  (`askWordsOf`). Both switch the Lead's avatar to `blocked`: its own shape, head tilted, eyes on the person
  (DAEX's pose on both platforms, not the engine's `!`). "Where should iPhone work
  run?" mirrors too: it lets the child go on, but only the person can answer it. It
  stays open when the child's turn ends (`pendingInputRequestOutlivesItsTurn`).
- **Reporting, anti-splice queuing & silent wakes:** With `childReportMode: "on_milestone"`
  (default), a completed subagent turn stays quiet only when its turn-start continuation
  snapshot is known, no human message landed in the turn, and either (a) the turn was the
  child's initial unsteered delegation or a pure continuation wake that newly armed a PR
  watch or scheduled one-shot wakeup (ignoring incidental same-repo watch handoffs such as
  `gh:` to local PR row adoption), or (b) the turn answered a strictly `remarks`-only PR
  watch wake (not stopped) while that exact watch in the same repository remains active.
  Later direct parent follow-ups, parent steers (including delivered id-less Codex steers),
  mixed turns, human messages (including optimistic Codex openings), terminal watches,
  unknown turn-start snapshots, and PR watch stops/transitions
  (`exhausted`, `checks_passed`, `checks_failed`, `conflicting`, mixed changes, unknown
  `changeKinds`, `merged`, `closed`, `unreadable`, `no_checks`, `merge_queue_removed`) wake
  the Lead even if the turn arms a new watch or timer. A pure fired one-shot wakeup wakes
  the Lead unless it arms a new continuation. Explicit `--quiet-report` and
  `--alert-parent` keep their overrides (unrelated queued messages do not clear an active
  alert or quiet mark; a human steer still clears `--quiet-report`). A nested Lead that
  explicitly ends a child-completion-only coordination turn with `daex chat no-reply` (with
  no surfaced issue, `lead-update`, mirrored card, alert, or human/parent steer) also stays
  quiet to its `on_milestone` parent Lead while other real crew (`countRunningCrew`) are
  still actively running, waking on its final result. Automatic milestone quiet carries
  `milestoneQuiet` through the outbox and external transport so the receiving parent
  re-evaluates it against its live Lead mode (switching to `immediate` or demoting wakes
  instead of muting, without overriding explicit `--quiet-report`, Stop, or `peer`), and
  `setSessionLead` refreshes any cached `externalChatContext`. A child in another
  project or on another computer gets the mode from its Lead's calls there
  (`leadReportModeOf`). Child reports arriving while a Lead is mid-turn wait until the turn finishes (never splicing a reply mid-sentence), and sibling completions
  coalesce up to 12 s while siblings run (immediate bypass on failure/needs-you/alert).
  A Lead reports verified milestones (including PR opens and merges) even while other
  helpers run. It gives a short checkpoint on a phase change, blocker or long wait,
  combining related news and skipping repeats. The status line does not replace that
  message. For a mid-turn update, `daex chat lead-update --text "<one line>"` posts
  a visible message that survives a quiet end to the turn.
  Normal text on background wakes renders visibly so final answers are never swallowed;
  intermediate coordination wakes can end silently via `daex chat no-reply` (`chat.leadSilent`,
  refused on direct user turns or completed crew summaries), hiding the turn with `done.quiet`.
  News after the no-reply (a report the turn reads, or a command or helper it started that ends)
  opens the turn again, as for a scout (`leadQuietTurn.ts`): what the Lead writes then shows, and
  the turn stays quiet only if it writes nothing, or its whole reply is one of a fixed list
  of words that a report came in ("Noted.", "Got it", "OK"), which is quiet on any background wake
  unless the person asked to see every one. Any other reply shows, however short.
- **Lifecycle & two-stage avatars:** Normal chats managing 3+ lanes offer a dismissible
  promotion card; Stage-1 Jev picks an immediate curated icon + color, and Stage-2
  automatically upgrades the avatar once after 2+ substantive user messages (unless
  `manuallyCustomized`) via the provider-family helper model using the official
  `open-bot-avatar` geometry prompt (`leadAvatarGenerator.ts`, `HELPER_PROMPT_OPENINGS.leadAvatar`);
  **Customize Lead…** offers Finish (`Fluffy` / `Flat` / `Glass`), Color, searchable 45-shape
  catalog, and a spacious custom prompt / "Match from chat" generator; generating an
  avatar closes the customizer while the Lead avatar shows its drawing ring, and a
  failed draw restores the previous avatar and reports the failure. **Delete Lead**
  lists the Lead's lanes, all ticked, in [the one delete window](../lanes/README.md#one-delete-window). The main checkout
  and the Lead's own lane stay, a lane something else uses is named and not ticked, and a lane that isn't ticked keeps
  its chats as normal ones. A ticked lane that sleeps says that chats missing from the list go too, and one that
  couldn't be read says only that some may be missing (`unseenChats`); neither shows once its chats are kept; **Save as Scout**
  graduates a Lead via `adoptChatAsBot` while re-parenting live children.
- **At rest on DAEX Cloud:** The saved row of a cloud chat carries the role
  (`CloudChatRowInput.lead`, sealed; `redactedSessionLead` takes secrets out and leaves out
  "drawing"). So a Lead keeps its place, its avatar and its threads while its computer sleeps
  (`savedChatSession`), and stays a Lead when its chat is restored on a new computer. The
  computer saves a promotion, a new look or a demotion at once (`noteFiling`) and checks again
  before it rests. A row from an older computer names no role, and the server then keeps the
  one it has. The menu entries, the header's look picker and the promotion card wait for a wake.
  The row says in the same way which chat it reports to (null: to none now), so a restored lane
  brings its parents back before their threads (`parentsFirst`).
- **Who makes a Lead:** The person, or an agent without a card, as for a lane: of a chat it
  starts (`lead` on the create, `--lead`) or of its own chat (`daex chat lead`,
  `agentSetLeadArgs` in `adeRpcServer.ts`). `setLead` stays user-only for everything else: no
  agent changes or ends a Lead, promotes another chat or calls `generateLeadAvatar`. An
  automation's own chat and an automation's own step make no Lead (`isAutomationChat`,
  `scopeAutomationAdeActionArgs`); an ordinary chat that a rule starts or writes to may
  make itself one, as any chat may. `leadMadeByAgent` holds the config to the role and a look from the
  catalog, with no drawing owed, on every path (`LEAD_CREATE_READERS`, `createSession`,
  `parseAgentChatCreateFields`, `cloudAgentActions.ts`, `withCloudParentGrant`,
  `cloudBootLaunch.ts`). The role grants nothing: access, spending and approvals are held to
  the maker as for any chat an agent starts.
- **CLI workers on DAEX Cloud (for a Lead).** A Claude Code or Codex worker there runs
  only as a CLI session: `daex new cli --machine cloud --provider <claude|codex> --model <id> --prompt "…"`
  (or `daex new chat --mode cli --machine cloud …`). Start one only with the person's
  consent, and say which billing applies first: the subscription's limits, or a saved
  key on that computer. A chat or Scout is never started on a subscription there. For a
  chat, use a key the person chose for that work or another model. The default
  for new personal Cloud chats does not apply to workers.
  Read `cloudChat` in `daex providers status --text` first (`cli_only` means CLI only).
  Never copy a sign-in to a cloud computer. Antigravity's Google sign-in is separate and
  works in its own Chat.

## Wait for an event

A one-time GitHub, Linear or private callback wait resumes its own chat or
tracked CLI through normal turn delivery. It appears under Active waits in
[Automations](../automations/README.md#chat-event-waits). Use scheduled work
for time, continuous PR Watch for ongoing changes, and `waitForEvent` for
a single condition. Scout groups outcomes by turn. An intervening message
stays in place, cancelled job names expand together, and a recovered tool
failure remains inspectable in the work log.

## Gotchas / fragile areas

**Scope and machines**

- **Personal chats** use the same engine with `surface: "personal"` and a hidden
  internal lane, but replace prompt, cwd, env, slash discovery, guidance and
  browser profile at the boundary. Never treat a missing lane or project id as
  personal scope. See [Personal chats](../personal-chats/README.md).
- **Provider-account injection lives in `buildAgentRuntimeEnv`.** Every
  Claude/Codex process a chat starts derives env there; a path that builds env
  from `process.env` silently runs as the machine's default account.
  `sessionProviderLookupEnv` is only for lookups that must not pay its cost.
- **Claude slash/skill discovery is not per-account** (walks ancestor `.claude`
  dirs, ignores `CLAUDE_CONFIG_DIR`). Known boundary.
- **Pointer reconciliation probes one Codex home**
  (`reconcileThreadPointerFromRedundantSources`); with all state gone, a
  non-default Codex account's chat starts fresh.
- **Identity session filtering:** only `listSessions({ includeIdentity: true })`
  lists CTO chats. Check this in every new chat list.

**Turns and events**

- **Event emission order.** Text, tools, status and `done` come from several
  async sources; `chatTextBatching` must flush on every non-text event.
- **Claude streamed tool input is not optional.** On idle turns
  `content_block_start` often has `input: {}` and the real payload arrives in
  `input_json_delta` chunks. Parse at `content_block_stop` and re-emit with the
  same item id, or task lists freeze.
- **Claude system subtypes are triaged at the type level**
  (`HandledClaudeSystemSubtype`, `IgnoredClaudeSystemSubtype`, `AssertNever` on
  the rest), so an SDK bump adding one fails typecheck. Triage it in both
  stream readers; never widen the ignored union to pass the build.
- **Provider failures are terminal once.** One visible `error` per turn and
  error identity, then terminal `status` + `done`. `willRetry: true` is a
  `provider_health` notice, not a failure.
- **Terminal transcript evidence outranks a stale active summary**
  (`chatTurnState.resolveTurnActive`, used by every rehydration path).
- **A detached chat closes the turn that died with its runtime:** on hydration
  DAEX appends one `interrupted` close-out and a notice (all providers).
- **Interrupt idempotency:** each adapter guards repeat `interrupt()`.
- **Steer delivery:** `deliverNextQueuedSteer()` runs on every turn-end path;
  rows being dispatched sit in `dispatchingSteerIds` so a completing turn cannot
  push them. The composer lists only messages the person queued: a pull request
  update, a crew report or a wake waits in the same queue unseen
  (`PendingSteerEntry.automatic`). Every runtime that drains its own queue (all but OpenCode and
  Copilot) persists `pendingSteers` (`MAX_PENDING_STEERS`), paths re-resolved
  within the lane root. Claude's runtime reads them back when it is made; any
  other chat moves them to its held queue at load, which the next turn start
  puts back ahead of later messages. A brain shutdown (`forceDisposeAll`)
  keeps every such queue; closing the chat cancels it. A cancelled message
  leaves the saved queue too (a teardown that cancels saves once its runtime is
  gone), and a load skips any entry the transcript already shows as sent or
  cancelled.
- **Auto-resume after a brain restart** retries only when its wake message is
  definitely absent and no turn started (60 s settling window).

**Pending input**

- **Derivation.** `derivePendingInputRequests` (`pendingInput.ts`) is the only
  renderer derivation. A `done` or mooting tool result only marks a card
  `sweptWithoutReceipt`; `resolvePendingInputs(derived, summary)` keeps it if
  the summary's `pendingInputItemId` names it. Only `pending_input_resolved`
  deletes. A stopped or failed turn marks every card except the two that stay
  open on the host (`pendingInputRequestOutlivesStoppedTurn`): a device pick, and
  a question answered by an ordinary message (`responseMode: "message"`), which
  the summary never names. Main biases toward over-claiming (`latestPendingInputItemIdFromEvents`),
  because the opposite bias wedges a chat with no card while sends are refused.
  iOS mirrors this split (`workPendingInputSweepState`); change both together.
- **Answering a card whose asker is gone still writes a receipt**
  (`settleUnclaimedPendingInput`). A question's answer, and an answer to an
  approval or question a restart cut off, goes to the agent as a hidden
  message (`metadata.pendingInputAnswer`) with no notice, and the card keeps
  the person's choice. Plan cards, cancels and subagents' cards have their
  own outcomes ([agent cards](agent-cards.md)). A card nothing can act on
  gets "That request is no longer active.", recorded as `cancel`.
- **An unanswered `approval_request` (or legacy `structured_question`) is never
  trimmed out of history** (`shared/chatPendingInputRetention.ts`, applied in
  main, renderer, cloud disk cache, and file-backed sync). When a byte-capped
  initial tail misses an older unresolved card, the brain and sync tail readers
  scan up to 1 GiB of pre-tail transcript bytes incrementally
  (`scanTranscriptPendingInputEnvelopesBeforeOffset`) so Desktop, Web, and iOS
  (`pinnedEvents`, including `chatLogV2` sequence-resumed subscribes for clients
  advertising `chatLogV2PinnedEventsV1` when the scan is complete) receive
  open cards on open; paging older history in an attached pane also re-derives
  pending inputs. A phone without that capability (app 1.1.23 and older) saves a
  pinned card as its log's oldest row and never fills the gap behind it, so it
  gets none (`peerKeepsPinnedEventsApart`): its snapshot starts at an open card
  that is near enough, with every row after it.
  One rule decides which cards are still open (`applyPendingInputEvent`). Every
  non-silent turn start names the cards open as it begins, also when there are
  none (`openPendingInputItemIds`), and closes the ones it leaves out. A start
  without the field is from an older version and proves nothing: it closes only a
  card the person had already sent a new message past. Clients hide such a card
  unless the host's `pendingInputItemId` claims it.
  The window can keep a card while the row that closed it is trimmed away, so
  the renderer remembers every close it has read (`closedPendingInputs.ts`): a
  card with a receipt never opens again, and one a turn start closed opens only
  when the host names it. The same item id asked again later is a new card.
- **No phantom "Needs you" when a card is gone.** Without a live runtime waiter,
  a restart-preserved wait (`awaitingInputAtLoad` / `persisted.awaitingInput`)
  only holds while an unresolved blocking card actually exists in the
  transcript; once a complete, successful transcript read confirms none exists,
  `awaitingInput` and stale `provider_structured` attention clear (a failed or
  incomplete read, or a transcript that is not there yet, never clears a saved
  wait). Similarly, when an external mirrored child card resolves for a Lead or
  Scout that advertised "Needs you" from host-level `activeMirroredCards` via a
  read-only summary read (`remember: false`) without an in-memory shown entry,
  `receiveExternalChildPendingInput` still notifies so the badge recomputes and
  clears without emitting a synthetic `closeMirroredCard` envelope.
- **Only the person ends a question a restart left open**: their answer, or a new
  message, whose turn start closes every remaining restart-preserved card with a
  `pending_input_resolved` receipt. Whatever starts work without them asks
  `hasOpenQuestion` first (a live waiter or a restart-preserved card). Only what is
  kept and tried again waits for the answer: a timer, an event wait, a held
  background completion, the automatic idle `/compact`; another agent's message
  is refused with the reason. That agent can see and answer the card as if it
  were live: `listPendingInputs` returns it with its request, kept from the read
  that found it (`awaitingInputAtLoadRequests`). Every other wake still runs (a subagent's report, a
  `chat send --after`, stamped `leavesQuestionsOpen` when it reads as the
  person's; with a live card that message waits for the answer), and its turn start names the card, which stays open. So does the
  automatic continue after a usage limit (`hostContinuation` `usage_limit_move`).
- **A Codex async question is a card, not a waiter** (`managed.asyncQuestions`);
  it never sets `awaitingInput`, or the composer would lock on an ignorable
  question.
- **`normalizePendingInputAnswers` keys answers by question id**; a shared
  `responseText` goes to the last answered question.
- **Codex says only "Reconnecting…" when it can't look its host up**; the
  cause is in the notification's `additionalDetails`. DAEX then asks the OS
  resolver and the DNS servers itself (`hostLookupDiagnosis.ts`, one probe
  per host, cached a minute). The OS failing while the servers answer is a
  stuck system cache (macOS mDNSResponder), shown once per turn as a
  `provider_health` notice with the flush command, or as the failed turn's
  card. Only Codex's own sign-ins have a known host (`codexLookupHost`); a
  preset, route, stored key, Bedrock, Google Cloud or proxied launch gets no
  diagnosis unless the error names the URL.
- **Every path that ends a Codex turn settles its cards**
  (`settleCodexPendingInputs`): interrupt, `turn/aborted`, teardown,
  `thread/deleted`, process error/exit. Runtime death passes
  `planApprovals: "preserve-cards"` so plan approvals can be rebuilt from the
  transcript; a completed turn passes `"retain-waiters"`; queue-preserving stop
  modes do not settle cards. Exactly one receipt per card.
- **Cursor and Droid settle their own cards too.** Stop, a failed turn, a
  runtime restart and teardown close Cursor's text-fenced question and plan
  cards and Droid's AskUser cards (`settleLocalCardsFrom`), not only the hook
  waiters, so a stopped chat is not left "Needs you".
- **Dismiss & settle** is one backend transaction (`settleTerminalSession`,
  `dismissPendingInputForSettlement`), never renderer `respondToInput` then
  settle.

**Transcript and memory**

- **The in-memory event ring is live-tail only** (64 sessions,
  `CHAT_EVENT_HISTORY_BUFFER_MAX_SESSIONS`). Never write a merged snapshot back
  into it (it once grew to ~1 GB). Quiet chats release history after 10 min
  (`releaseIdleChatHistory`), except a ring holding events a failed append did
  not write.
- **Compaction is one idempotent policy** for storage and wire
  (`shared/chatEventCompaction.ts`); new heavy fields go in its cap table. See
  [Persisted transcript](transcript-and-turns.md#persisted-transcript).
- **Opening a remote transcript** shares a pending read across panes on
  the same session, connection and resume position. The first bundle asks
  for history and summary. Provider status, project settings and commands
  load through their own caches after the bundle. A retained feed and matching
  cached tail on the same connection skips the opening read for up to five seconds.
  Reconnect and recovery reads bypass that window.
- **Transcript reads** merge fragments by `messageId`/`turnId`
  (`MAX_TRANSCRIPT_READ_CHARS` 120,000).
- **Resume-time splice repair** (`chatEnvelopeSpliceRepair.ts`) rebuilds runs of
  split Claude text with SDK ids; other lines stay byte-for-byte; writes via
  temp rename with a one-time `.splice.bak`; files over 64 MB skipped.
- **Persisted state is versioned** (`PersistedChatState`, version 2); change the
  format only with a version bump.
- **Continuity recovery:** a resume failure never silently replaces the saved
  thread. DAEX classifies it and emits a `continuity_recovery` notice
  (`ChatContinuityRecoveryCard`); a `thread_missing` thread is rebuilt once from
  the conversation. When a Codex writer lock blocks resume, DAEX asks
  [its own app-servers](agent-routing.md#one-app-server-for-many-codex-chats)
  to release the thread. If the lock persists, DAEX tries to fork the thread,
  then rebuilds from the conversation if the fork fails. A project CTO with a
  recovery notice can start a fresh provider thread in its existing chat. If
  an earlier recovery moved it to another chat, its next send starts that
  fresh thread. Schedules paused by an earlier recovery can be resumed from
  Scheduled Work. Cancelled schedules need to be recreated. Cursor Cloud
  keeps its existing recovery flow. Pointer ledger:
  `.ade/cache/chat-sessions/thread-pointers.jsonl` (see
  [Storage and recovery](../storage-and-recovery/README.md#durable-metadata-and-chat-continuity)).
- **An unchanged head sha is not an empty turn:** `collectTurnDiffSummary`
  compares against the working tree and untracked files.
- **Text limits** cut at code points (`shared/codePointText.ts`).

**Presentation**

- **Transcript measurement is in layout pixels.** The hosted web zooms with
  `body { zoom }`; rect values go through `toLayoutPx()` (`lib/webZoom.ts`).
- **Command text is redacted before it is shortened**
  (`redactCommandLine` / `oneLineRedacted`, `shared/secretRedaction.ts`; shell
  args via `maskShellCommandArgs`). Placeholders like `$TOKEN` stay visible.
  iOS mirrors it in `WorkCommandRedaction.swift`.
- **Hidden Unicode in approval cards is surfaced visibly**
  (`shared/approvalText.ts`, `ApprovalText.tsx`, iOS `WorkApprovalText.swift`):
  invisible control, bidi, and default-ignorable characters render as named
  runs with a warning chip, while valid emoji sequences stay intact.
  `acpPermissionBridge.ts` preserves edge control/bidi characters so they are
  never stripped before display.
- **Refusals:** `classifyProviderAccountRefusal`
  (`shared/providerAccountRefusal.ts`) returns `plan`, `auth`, `model` or none.
  Only `auth` marks sign-in failed; a usage limit is never `plan`.
- **`disable-model-invocation` skills** are withheld from the injected skill
  list (the user can still run `/<name>`).
- **Cursor local chats read images** from `~/.cursor/projects/<slug>/assets/`
  and `<project>/.ade/attachments/` (read-only grant in `cursorSdkPolicy.ts`;
  the attachments grant needs the explicit project root and fails closed).

**Config and MCP**

- **Caller MCP strict mode is a guarantee on Claude only.** Read
  `strictRequested`, then `level === "enforced"`; never infer isolation from
  `delivered: true`. An explicit `strictMcpConfig: false` must survive create.
- **New `ai.*` config fields go in both `coerceAiConfig` and `mergeAiConfig`**
  (`projectConfigService.ts`) and in `AiConfig`. The merge replaces, local wins.
- **The Codex plan-limit notice** re-arms only on a real low reading, never on
  `null`.
- **A compacted CTO thread is replaced, not re-injected**
  (`refreshCtoProviderThread`; see [CTO](../cto/README.md#what-the-cto-is-given-each-turn)).
- **Parallel launch recovery:** change `AgentChatParallelLaunchState`,
  `registerIpc.ts`, `preload.ts` and `global.d.ts` together.

## Find in a chat (⌘F)

⌘F in a chat pane opens a find bar over the transcript (`ChatFindLayer.tsx`,
`useChatFindIndex.ts`, shared plumbing in `renderer/lib/findScope.ts`).

- It searches `presentedRows` (before folding) as a reader sees them: user
  bubbles, replies with markdown reduced to displayed text, plan checklists. It
  skips reasoning, tool output, duplicate answers and queued steers.
- The pane backfills history, so a chat under the resident cap is searched in
  full; while pages load the count reads `N+`.
- Moving uses `scrollToRowKey`, which opens a hiding fold first. Jumping to a
  search result outside the resident window requests a bounded slice via
  `aroundSequence` (and pages forward with `afterOffset`), showing "Jump to
  latest" to rejoin the live tail while keeping docked prompt-bar ads anchored
  to a compacted live tail (`compactSponsoredTailEvents`).
- Painting uses the CSS Custom Highlight API (`ade-find`, `ade-find-active`),
  never touching reply DOM. Closed, it costs nothing.
- ⌘K offers `Find "…" in this chat`.
- In every find bar (chat, diff, browser page) Enter / Shift+Enter and ⌘G /
  ⇧⌘G (Ctrl on Windows and Linux) step matches. The chords are `find.next` and
  `find.prev` in `shared/keybindings.ts`, rebindable under Settings › Keyboard
  (scope "Find bar").
- Clear timer/frame handles on unmount, not just cancel them.

## Built-in browser

The DAEX browser (`main/services/builtInBrowser/*`) is a main-process broker of
`WebContentsView` tabs on one shared profile (`persist:ade-browser`), shown as
the Work tools Browser panel (`ChatBuiltInBrowserPanel.tsx`) and the Browser top
tab. Agents drive it with `daex browser …`.

### Authentication and trust

- Touch ID WebAuthn on signed macOS builds (keychain group
  `VQ372F39G6.com.ade.desktop.webauthn`; source builds need
  `ADE_ENABLE_TOUCH_ID_WEBAUTHN=1`). Credentials are device-bound, not iCloud
  passkeys. No Apple Passwords or arbitrary Chrome extensions.
- Cookies stay as the site set them; a clean restart restores tab URLs only.
- HTTP Basic/proxy auth (`builtInBrowserAuthentication.ts`) opens a sandboxed
  modal when the tab is shown locally and surfaces `pendingHttpAuth` to remote
  viewers (web `RemoteBrowserTabs.tsx`, iOS `WorkToolsSheet.swift`) via
  person-only `httpAuth` input; credentials are never stored or logged, and
  agent actions fail fast with guidance rather than waiting or answering.
- **Self-signed local certificates** can be trusted for local/private hosts
  only (`builtInBrowserCertificateTrust.ts`), per profile, host, port,
  fingerprint and error, via **Trust and reload**. Only trusted-renderer IPC can
  trust; agents can read the failure but not approve it.
- The context menu opens only for the visible active tab of a focused window,
  so an agent's synthetic right-click cannot pop it.
- Search engine is a machine-wide setting (Settings → DAEX browser).

### Chrome identity, tab ownership, cleanup

- The browser presents a clean Chrome UA and client hints — including in
  dedicated and shared web workers (`builtInBrowserChromeIdentity.ts`, tab
  preload `installChromeBrandHook`) — so Google and Turnstile pages work;
  Google sign-in may still refuse (login import is the fallback).
- Unfocused cross-site iframe typing and click-to-focus route through CDP
  flattened child sessions (`builtInBrowserFocusedFrameInput.ts`,
  `builtInBrowserPointFrameInput.ts`) so agents and remote viewers can click
  and type into embedded checkout/captcha iframes even when the tab is
  unfocused.
- **Tab owners** (`browser/browserTabOwnership.ts`): you, a chat, or free. Real
  input on the visible tab, hand navigation, Attach to chat or **Keep** makes an
  agent's tab yours (`keptByPerson`).
- The strip (`BrowserTabStrip.tsx`) is always drawn, even for one tab or
  none, and the front tab always shows its close button, so the last tab can
  be closed (that leaves the launchpad). Agent tabs group under their chat;
  the group label carries a robot and the chat's name. A tab of yours an
  agent is using right now shows the accent dot. One browser per project
  profile, never per lane; the **This lane only / All lanes** toggle filters,
  and in All lanes a dot in a lane's colour marks another lane's tab (no lane
  outline). The other machine's tabs and the watched one live in
  `useRemoteBrowserTabs`; per-tab tunnels live in `useBrowserTabTunnels`.
- **Agent tabs clean themselves up**: the brain reports chat lifecycle through
  `chatBrowserLifecycle`; unkept tabs close 15 min after the chat goes idle
  (`CHAT_IDLE_CLOSE_MS`) and at once when the chat ends or its lane is archived;
  a 2 h sweep catches lost signals.
- Background tabs sleep after 30 min unless they hold something a reload would
  lose.
- `browserPanelNormalizers.ts#normalizeTab` is a field allowlist: add new tab
  fields there.

### Tabs on other machines

Tabs stay on the machine that opened them. A pane pinned to another machine
lists its lane tabs behind one button at the end of the strip, named for the
machine with a count (`RemoteMachineTabsButton` in `RemoteBrowserTabs.tsx`),
never as a second strip. Picking one plays
[live video](../computer-use/app-control.md#live-video-and-input) under
"Watching a tab on <machine>", and **Take control** sends input on the same
socket. An older machine streams frames (`work_tools.readBrowserTabFrame`,
~4 fps, 6 s watch) and takes input as frame fractions
(`work_tools.sendBrowserTabInput`). A machine that fails three list reads in a
row lists nothing, and a watched tab that is gone, or a pane that lost its pin,
stops being watched, because the viewer hides the local page under it. A
frame carries `loadError` when the tab's page failed to load (Chromium paints
that plain white), and the desktop viewer and the iPhone card say why instead
of showing a white picture; an older host omits it. Reading frames and
sending input are both person-only (`ADE_ACTION_USER_ONLY`). Remote controller peers can request a
matching viewport (`builtInBrowserRemoteViewport.ts`): phones request a
phone-size mobile viewport, while desktop/web viewers request a non-mobile
viewport (`mobile: false`, gated on `supportsDesktopViewport` for older hosts).
`workTools.openBrowserTab` opens a lane's dev server from the phone (loopback
ports the lane serves only). After stopping a browser recording in a chat
panel, the completion toast offers **Attach to chat** alongside **Reveal**.

### Tunneled tabs

A loopback URL on a remote pin loads through a forward on
`http://127.0.0.1:<ephemeral>`. The address bar shows the remote address
(`localhost:5173`) with an "on <machine>" badge, never the forward port. The
panel keeps which tab is tunneled, and the preload remembers every forward
this window was handed by its local port (`remotePortForLocalForward`), so:
a remounted panel describes a tab already on a forward again
(`builtInBrowser.describeOwnForward`, which makes no forward), and
an address on one of our own forwards, typed or pasted, means the remote port
behind it, not that port on the other machine.

Forwards die with the app, and main restores each tab at the forward address
it last loaded. `useBrowserTabTunnels` saves each tab's tunnel by tab id
(tab ids survive a restart; at most 64, account-owned, never on the hosted
web client), so a restored tab is described as the other machine's again, and
Reload on a tunneled tab loads the remote address through a new forward
instead of reloading a dead port. The Work pane's status line reads the same
record (`browserTabDisplayUrl`).

### The page going blank

The page is a native view over the renderer, so it is hidden whenever
something must paint over it, and a pane that believes it is shown while main
has it hidden is a blank box. Rules that keep it from sticking:

- `useNativeBrowserViewBounds` skips a placement equal to the last one it sent.
  Main reports `visible` with every status, and `reassertIfHidden` sends the
  placement again (throttled) when main says hidden but the pane asked for
  shown. A hide from outside a panel must emit a status (`setBounds` does) or
  the panel cannot see it. The one hide that emits none is main detaching a
  service from an inactive window, on purpose: a status there would have the
  other window's panel pull the page back. User actions cover it (below).
- The Work pane hides the view only when the browser really leaves (tool
  switch, close, inactive, unmount), never when `browserViewRoot` changes: it
  is rebuilt from the machine binding on every reconnect.
- Reload, a new tab, a tab switch and a navigation send the placement again
  and end watching a remote tab.
- Main re-attaches the front tab's view when a pane sends the same visible
  placement while that view is not in the window (`view_reattached` log).

### New tabs, presets, find, dev servers

- A new tab is a launchpad on `about:blank` (Clipboard, Local servers, Recently
  used); DAEX sends no request nobody asked for. Recents are sanitized
  (`browserRecentUrls.ts`: no query, no credentials, no ephemeral loopback
  ports).
- ⌘F and ⌘W arrive through the app menu (`IPC.appCommand`,
  `lib/appMenuCommands.ts`); the browser claims them only when it holds the
  keyboard.
- A device preset owns the tab's debugger (CDP emulation, re-applied on
  navigate) and is letterboxed at exact CSS size; DevTools refuses an emulating
  tab.
- **Dev servers are discovered, never probed**: PTY ready lines, agent shell
  output and a listener scan in the lane's runtime
  (`devServerRegistry.ts`), published as `dev_server_event` and
  `work_tools.listDevServers` to every machine. `browser.autoOpenDevServer`
  (default true) opens a background tab once per lane and port.
- `daex browser proof --har` files a `browser_trace` artifact (needs network
  logging).

## The Browser top tab

The DAEX browser is also a top-level tab beside Chats
(`renderer/components/browser/BrowserPage.tsx`, route `/browser`,
`browserTabOpen` in the app store). It needs no project.

- It mounts `ChatBuiltInBrowserPanel` with `projectRootOverride={null}`: the
  `personal` collection on the shared profile.
- The page lives in main; leaving hides the view and coming back re-attaches it.
- Entry points: the home **Browser** button, `Mod+Shift+B`
  (`shell.browser.open`), and link routing from docked/Chats chats.
- Without a chat, Inspect and Attach hide. **Ask agent** docks a project-less
  chat (`usePersonalChatPaneScope`); the front tab goes into its composer as a
  `<ade-browser-tab …>` token (`shared/browserTabMention.ts`) and is handed to
  the chat with `handTabToChat` (renderer-only; agents cannot call it).
- The token text (`browserTabTakeoverHint`) tells the agent to claim the live
  tab (`daex browser claim --tab <id>`), not fetch the URL.
- Off-screen tabs are muted unless media started on screen
  (`builtInBrowserMediaHooks.ts`).
- The dock chat lives on the Chats tab's machine; the browser is always this
  computer's.

## Attach to the user's own browser

Only when the user asks, an agent runs `daex browser attach [--tab …]
[--browser chrome|edge|brave|arc|helium|chromium]` on the chat's machine; page
commands then act in the user's tab and print `target: your <browser> on
<machine>`. `daex browser detach` returns. Details:
[computer-use README](../computer-use/README.md#attach-to-the-users-own-browser).

## The corner card and parked preview views

`WorkLiveCornerCard` shows the browser when the Work tools pane shows something
else ([UI surfaces](../terminals-and-sessions/ui-surfaces.md#the-floating-live-preview-card-worklivecornercardtsx)).

- `builtInBrowserPreviewStream.ts` is refcounted per owner, skips rather than
  queues, pauses while hidden; it is not a recording.
- A watched tab is **parked** off every display (a detached view has no surface
  and captures come back empty). A view that never surfaced is **warmed** for
  `BUILT_IN_BROWSER_PREVIEW_WARM_MS` (120 ms) at the window's bottom-right
  corner first; do not lengthen it.
- A parked view keeps its size (`parkedPreviewSize`: 1280×800 when recording,
  the preset size, else the last settled panel rect via
  `createPanelRectSettler`, else 960×600). A size change off-screen needs a
  warm (`surfacedSizes`).
- Main-frame load failures set `loadError`; the card steps aside.

## The Work tools pane on iOS and the hosted web client

The pane runs on the desktop; iOS and hosted web get a **read-only mirror**
built by `apps/ade-cli/src/services/workTools/workToolsStateService.ts`:

- `activeTool` / `openTools` from the desktop renderer
  (`work_tools.setActiveTool`, in memory only); unknown tool ids drop.
- `browser` proxied from the desktop bridge
  (`built_in_browser.getStatusForRuntime`, scoped by `projectRoot`); without a
  desktop, `browserUnavailable` explains. Every open chat polls this state, and a
  phone's later requests wait behind that poll. So the read stops after 3.5 s, and
  a desktop that did not answer is not asked again for 15 s. A person's tap that
  opens or closes a tab always asks (`askDesktopNow`).
- `appControl` read in-process.
- Frames never travel with state; clients fetch the newest observation through
  `workTools.readObservationPreview` (only inside the observation cache roots,
  images only, ≤ 10 MiB).
- `work_tools` reads are lane-scoped and deny by default for non-user callers
  without a resolvable lane; `callerLaneId` is always stripped; the CTO is
  exempt.
- Hosted web shows `WorkToolReadOnlyView`; iOS shows lane tool chips
  (`WorkLaneToolChips.swift`) and polls only while visible; `daex work-tools
  state` prints the mirror. Both remote commands are optional
  (`MOBILE_SYNC_OPTIONAL_REMOTE_COMMAND_ACTIONS`).

## Agents open panes: `daex ui show`

<a id="agents-open-panes-ade-ui-show"></a>

`daex ui show <surface>` (`apple`, `mac-desktop`, `app-control`, their
`floating-*` forms, `browser`, `proof`) asks a desktop to show a surface of the
agent's own chat. `daex apple show [--floating]` is the same.

1. The brain (`workToolShowRequests.ts`) publishes `work_tool_show_request` on
   the runtime event stream.
2. `renderer/lib/workToolShowRequests.ts` routes it to the pane registered for
   that chat (`useWorkShowRequests.ts`, `useChatPaneShowRequests.ts`).
3. `shown` only when the surface is mounted, has width and the window is visible
   (`workToolOnScreen.ts`); a closed tools pane floats the player instead.
4. No pane showing the chat → `held` (expires after 10 min). No answer in 8 s →
   `no_desktop`.

Agent input to the Apple device sends automatic float requests (`auto: true`, at
most every 5 s), never held.

## "An agent is using the browser"

A pulsing globe (Work tools tab, iOS Tools sheet) shows a chat driving the
browser; the session's row and header show a browser mark from the brain's
record instead ([tool-use marks](../terminals-and-sessions/ui-surfaces.md#tool-use-marks)). Presence is derived from `built_in_browser.*` commands
that carry a chat, never announced (`builtInBrowserPresence.ts`): expires 20 s
after the last command, held while recording or watched (10 min cap), cleared
on tab close, capability revoke or login handoff. Desktop gets `agent-presence`
events (seed via `builtInBrowser.getAgentPresence()`, not `getStatus`, which
loads every tab); read-only clients get `agentBrowserPresence` in the Work-tools
lane state.

## Where the chat service runs

The chat service is built once per project inside the runtime that owns it: the
Electron main process for a local window, the remote `daex serve` daemon
(`apps/ade-cli/src/bootstrap.ts`, same `createAgentChatService`) for a remote
one. Renderers and iOS render chats; they never run them.

### One brain per chat

Two brains can share one DAEX home (a dev brain beside the installed app). Each
chat's persisted state carries a `runtimeOwner` stamp (`chatRuntimeOwnership.ts`):

- **Only the owner drives a chat.** Mutating calls go through
  `assertChatRuntimeOwnedHere`; elsewhere they throw
  `ChatRuntimeOwnedElsewhereError` naming the owner's socket
  (`daex --socket "<owner>" …`).
- Live ownership crosses DAEX homes; a dead owner's chat can be adopted when its
  provider account is available here.
- A secondary brain yields unattended work (recovery, prewarm, wakes) to a live
  installed machine brain; a chat stamped with an installed brain's socket waits
  for it (`isMachineBrainSocket`).
- **The machine brain takes its chats back:** a send there asks the owner to
  release (`takeChatRuntimeOrRefuse` → `chat.releaseChatRuntime`, 10 s). A busy
  owner answers `busy` (`ChatRuntimeBusyElsewhereError`).
- A non-owner never re-stamps or releases, reports `runtimeOwnedElsewhere`, and
  defers the chat's scheduled work.

## Provider capability profiles

`shared/providerCapabilities.ts` holds one profile per provider and surface:
`PROVIDER_PROFILES[provider].chat` and `.cli`, keyed on all 13 providers
(`ProviderId`, from `CHAT_PROVIDER_IDS`). A missing provider or a missing field
is a compile error; there are no optional fields and no defaults. Each field
says how it is delivered: `native` (the vendor's mechanism, DAEX maps it),
`daex` (DAEX runs it itself), `partial` (with the `gap`) or `none` (with the
`reason`). Caller MCP keeps its own vocabulary (`enforced`, `best-effort` with
a residual, `unsupported`).

The chat profile covers steer (`inline`, `interrupt`, `queueReorder`,
`liveRedirect`), stop (`background`, `keepQueue`, `perTask`), `goals`,
`subagents`, `compaction`, `rewind` and `mcp`. The CLI profile covers
`turnState`, `mcpAtLaunch`, `goals`, `signIn` and `skills`. The support words
(`Support`, `none`, `ProviderId`) live in `shared/providerSupport.ts`, so both
table modules import them without importing each other.
`shared/providerCapabilityTables.ts` (re-exported by `providerCapabilities.ts`)
holds the per-provider tables outside the surface profiles: gates a surface
reads (`PROVIDER_CONFIG_FILE_PERMISSIONS`, `PROVIDER_AUTO_PERMISSION`,
`PROVIDER_SHELL_PASSWORD_PROMPTS`,
`PROVIDER_MEDIA[…].generated`) and records of each provider's decision
(`PROVIDER_USAGE_LIMIT_RESUME`, `PROVIDER_RATE_LIMIT_RECOVERY`,
`PROVIDER_AUTO_TIERS`, `PROVIDER_APPROVAL_REVIEWER`). The old tables are views of the profiles:
`ACTIVE_TURN_DISPATCH_MODES`, `queuedSteersCanReorder`,
`activeTurnInlineCarriesAttachments`, `activeTurnInterruptContinues`,
`CTO_LIVE_REDIRECT_PROVIDERS` (a provider must have `liveRedirect` and a
non-queue mode), `providerStopModeSupport`, `providerSupportsPerTaskStop`,
`SUBAGENT_CAPABILITIES`, `providerSupportsManualCompact`, `CALLER_MCP_SUPPORT`;
the goal card and the `chat.*Goal` actions read `goals` (see Goals), and the chat pane reads `rewind` directly. `chatProfileFor` returns an
all-`none` profile for a provider with no row. Static facts only: facts that
depend on the lane's machine (a CLI version, a Cursor Cloud run) stay with the
session.

**Adding a feature:** add the field to `ProviderChatProfile` or
`ProviderCliProfile`, fill it for all 13 providers (the compiler lists the
ones left), and make the surface read the field. A provider that cannot do it
gets `none` with a reason the UI can show. Never add a `provider === "x"` list.
The iOS app still copies several of these tables by hand
(`WorkModels.swift`); change them together.

## Caller-injected MCP

An embedder (the DAEX SDK, or `daex chat create --arg-json`) can pass MCP
servers at create time, plus a tristate `strictMcpConfig` that withholds the
user's own MCP config. They merge with DAEX-managed servers.
`CALLER_MCP_SUPPORT` in `shared/callerMcpServers.ts` is the source of truth;
`resolveCallerMcpCapability` reports it as the session's `mcpCapability`
(`level`, `mechanism`, `residual`, `delivered`, `strictRequested`).

- Strict is **enforced only on Claude**; Codex, Cursor, Droid, OpenCode, Muse,
  Copilot and the five ACP agents are best-effort with a named residual; Pi
  refuses injected servers. A Devin Cloud chat gets none (its relay has no MCP
  injection). The rows are each provider
  profile's `chat.mcp` ([Provider capability profiles](#provider-capability-profiles)).
  On Codex it turns off every server in the chat account's `config.toml` and in
  each project `.codex/config.toml` from the chat's folder up to the repository
  root (`codexConfiguredMcpServers`).
- Absent `strictMcpConfig` loads the user's MCP, except on the lightweight
  profile (SDK/personal chats), which is strict by default.
- Create refuses invalid servers, reserved names (`computer_use`, `daex-cto`,
  `daex-apps`, `ade-cto`, and underscore/case variants), transports the provider cannot express (Codex has no SSE), more
  than `MAX_CALLER_MCP_SERVERS`, or any injected servers on Pi.
- See [DAEX SDK](../sdk/README.md#strict-mcp-honesty).

## The MCP registry

DAEX saves connections from Settings › Integrations › MCP servers in the
account setting `mcp.servers`. Current and future projects and computers, including
DAEX Cloud, are selected by default for a first connection. A project's
`mcp.access` rule can restrict which accounts reach ordinary chats.
Credentials sync through the account vault to the computers selected for
each connection. `registryMcpServersForLaunch` resolves
through `resolveMcpRegistryForLaunch` (`mcpRegistryLaunch.ts`) from the account
settings cache, so offline launches work. Caller-injected servers win on name
clashes. See [MCP servers](../onboarding-and-settings/mcp-servers.md).

- Not on the light profile or with `strictMcpConfig: true`.
- Only providers with `registryMcpSupport` (`shared/callerMcpServers.ts`) get
  them. Pi registers them in its worker
  ([Pi MCP servers](agent-routing.md#pi-mcp-servers)); the five ACP agents via
  `session/new` (`acpMcpServersFor`; the session keeps only the transports the
  agent advertises in `initialize`, so Antigravity gets stdio only; a Devin
  Cloud chat gets none); Copilot via the SDK's `mcpServers`.
- Unusable transports, missing secrets and expired sign-ins get a warning
  notice (`mcpRegistryLaunchNotices`), the same on every provider.

## Caller-supplied permission policy

An embedder can pass `permissionPolicy` (`allowedTools`, `deniedTools`,
`autoApproveMcpServers`, `sandboxRoot`, required `fallback` `"ask" | "deny"`),
normalized by `shared/permissionPolicy.ts`, persisted, and re-read on every tool
call. It applies on the personal (SDK) surface only; on a Work chat it is
ignored and logged once.

- With a policy and no explicit provider permission, DAEX uses settings that
  still raise requests (`claudePermissionMode: "default"`,
  `codexApprovalPolicy: "on-request"`, `codexSandbox: "workspace-write"`).
- **Claude:** a `canUseTool` gate; `Bash` names no path, so tool rules then
  `fallback` decide it. Under `suppressAlwaysAllowRule`, "Allow for session"
  becomes a one-shot allow.
- **Codex:** the sandbox decides first; the policy governs only sandbox
  escapes; `sandboxRoot` replaces the lane as the containment root. Codex raises
  no approval for plain MCP calls. In plan mode a `daex` or `gh` read leaves the
  sandbox without a card only when the policy names a `sandboxRoot`.
- **Cursor:** the worker does not hold the policy, so it sends every MCP call of
  such a chat to the host (`hostDecidesCursorHook`), also with full access. A tool
  that the policy allows runs without a card, but the path guard and plan mode still
  refuse it. A resource tool (`FetchMcpResource`) follows the rules for its own name and
  for its server, and a refusal wins. A list of the resources of all servers goes to
  `fallback` when `deniedTools` refuses it on one of them. With `fallback: "deny"` no call
  gets a card: a tool of Cursor itself runs when `allowedTools` names it, or when the mode
  does not ask about it.
- **Copilot:** with `fallback: "deny"` no permission request gets a card. A sandbox bypass, a
  request that the organization wants a person to approve, and a plan-mode call that does
  not only read are refused there, also when the policy allows the tool.
- **Plan mode and side chats:** an "allow" of the policy opens only a call that
  reads. On an ACP agent the answer is `allow_once`, never "always", and a read is a
  command that DAEX knows as one, or the agent's own tool for a file, a search or a web
  page. `acpOwnToolReads` knows those tools by name, for each agent; a call that names an
  MCP tool, or a tool that is not on the list, is not one of them. Any other call
  gets the `fallback` (`policyVerdictInPosture`). A Codex command or MCP call that a person
  allowed for the session is also accepted only once there.
- `PERMISSION_POLICY_SUPPORT` in `shared/hostSessionConfig.ts` is the source of
  truth. See [DAEX SDK](../sdk/README.md#permission-policy-and-approvals).

## Durable scheduled work

### Creating a schedule

Every chat runtime and tracked provider CLI can create a DAEX-owned schedule
with `chat.createScheduledWork`: a prompt (≤ 4,000 chars) and exactly one of
`delaySeconds`, `runAt` (ISO with offset or `Z`) or `cron` (five fields, brain
machine's local zone; `recurring: false` for one shot). The result carries the
brain's IANA `timeZone` and `nextRunAt`. Ids are `action:<sessionId>:<uuid>`.
Chats get the wake through `messageSession({ kind: "wake" })`; tracked CLIs
through `ptyService.sendToSession` at a verified prompt boundary. Recurring rows
expire after seven days.

**Claude SDK chats** can also arm `ScheduleWakeup`, `CronCreate` and `/loop`.
Claude owns the job id; DAEX records a job only after the successful
`PostToolUse` hook and mirrors it durably as an independent delivery guarantee.
`CronCreate` always creates a new job.

**Droid SDK chats** can arm Droid's loops (`loop_create`, droid 1.23+): a
five-field UTC cron that always recurs. Droid keeps a loop in its local daemon
and runs it only while the session is open, so DAEX mirrors each successful
`loop_create` result as its own UTC cron row `droid-loop:<loopId>` and delivers
it itself (`droidLoopScheduledWork.ts`, `mirrorDroidLoopToolEvent`). A
successful `loop_cancel` cancels the row; `loop_pause` / `loop_resume` pause and
resume it. The row expires when Droid's loop says it does, else after seven
days. Droid's own copy is advisory and is not cancelled by DAEX (its CLI
refuses loop commands from outside the session). Droid terminals are not
mirrored.

### The durable schedule store

Project-scoped SQLite `kv` key `agent-chat:scheduled-work:v1`
(`chatScheduledWorkScheduler.ts`), built by both Electron main and `daex serve`.
Records hold the owning session, provider ids, full prompt, timing, pause state
and expiry. Claude's Stop-hook `session_crons` snapshot reconciles the mirror,
but only for its exact provider-session owner, and DAEX keeps the full prompt
from `PostToolUse`.

### Firing a schedule

- On start, an overdue one-shot fires once with `late: true`; an overdue cron
  runs one catch-up turn (missed intervals are not replayed).
- Claude-owned rows usually fire natively (`claimNativeFire`, which needs an
  explicit SDK cron-task start); DAEX's backstop timer is 90 s later.
- **Mid-turn**, a due row stays `scheduled` and retries every 20 s; it never
  goes into the turn's input queue.

### Schedules across brains

Every brain that opens the project sees the same rows. To deliver, a brain
inserts `agent-chat:scheduled-work:claim:<id>@<fireAt>` with `insert or ignore`;
only the winner delivers, the others adopt its outcome. A brain yields chats it
does not run to the owner or the machine brain. A refused wake (signed out,
blocked) completes as `Not delivered: <reason>`; disk pressure and ownership
refusals release the claim.

### A project copied to another computer

A copied project folder brings its timers along. A timer runs on a computer only
when it was set or resumed there: `timersStartedHere.ts` keeps one empty note
for each in `<DAEX home>/project-data/<key>/timers/`. Without a note, the row
shows Paused ("Made on another computer") and waits for Resume, for the chat or
for that row. A message from the person does not start it, and an agent's Run now
is refused. The agent is told once, ahead of its next turn.

- The wait is in memory only (`waitingIds`). The stored row does not change, so
  the first computer goes on as before.
- A project that this computer had before there were notes gets a note for every
  timer at the first start. `agent_chat.timers_loaded` logs how many wait.
- A chat that moves makes its timers again on the other side, so they run there.
  One that waits moves as paused.
- A timer that an older DAEX sets after the update also waits at the next start.

### Unattended cap

Runs in a row with nobody answering pause a chat's schedule
(`autoPauseReason: "unattended_cap"`) past 120 fires, or past 30 fires each
under 5 minutes after the last; a 6-hour gap starts a new streak and a reply,
the person's Run now or un-pausing clears it (an agent's Run now does not).
A recurring cron whose runs are at least 5 minutes apart (5-minute, hourly,
daily) never counts toward the 120 (`isSteadyRecurringCron`); one-shot and
`loop` wakes do. A cron whose chat refuses 12 runs in a row before a turn starts
(`MAX_REFUSED_CRON_RUNS`: a provider signed out, for example) pauses the same way,
with the last reason in its row: no turn exists that could stop it, and its timer
would keep a cloud computer awake. Into a scout thread, scheduled wakes also follow
the CTO's [unattended wake chain](../cto/README.md#unattended-wake-chain): while
that chain is paused, a due row pauses with `autoPauseReason: "wake_chain"` and no
retry timer, and the person's next message there lifts it
(`noteHumanActivity`).

### Rate limits on OpenCode Zen's free tier

After three consecutive scheduled turns end at a Zen rate limit without text,
output tokens or tool work, a recurring job skips runs until the reset OpenCode
reports. Without a reset time, it aims for a 30-minute gap, keeping the cron's
time zone and avoiding a delay past expiry or into another day's run window.
Trying several Zen models in one turn counts once. The chat shows a notice
when the delay begins. The job owns the retry so a separate automatic chat
continuation does not run at reset. The desktop and web recovery card offers
**Change model** and **Run now** for that job. A reply, resuming the
job or a successful **Run now** restores its usual cadence. One-shot wakes
and other jobs keep their own schedules.

### Schedules on a DAEX Free Model

A DAEX Free Model runs only while the person has the chat open, so it takes no
scheduled wake (`adeFreeModelBlockReason`, also for a wake that arrives while a
turn runs). A chat that runs one takes no new schedule, and refuses Resume and
Run now. A model switch onto one pauses the chat's schedules row by row, with
one notice and `agent_chat.free_model_scheduled_work_paused`. A wake that comes
due there does the same and starts no turn. DAEX lists the rows it paused
(`freeModelPausedWork`), and a switch to any other model lifts those. A chat or
a row that the person paused stays paused, and timers made on another computer
still wait for the person's Resume. DAEX's own continues are not armed there:
after a restart the hold is `free_model` (`restartResumeHold`), a usage limit
fails the turn and pauses nothing (no `usageLimitResume`, no held queue, so a
model switch sends nothing), and a fallback chain that ends there stops. After a limit
or a model move, the chat's own continue goes before an overdue wake
(`shouldDefer`). A wake on the paid backup of a free model runs there; the
person's next message takes the chat back.

### Schedule teardown

Deleting or archiving a chat cancels its schedules. Claude-owned jobs get an
exact-id `CronDelete` (DAEX waits up to 30 s); an unreachable owner never blocks
chat management. Continuity loss and lane teardown pause durable provider rows
(recoverable in Settings) and cancel local-only work. Quit and project close end
rows as `completed` (at rest) or `detached` (work in flight); schedules stay
armed for restart.

### Schedule delivery

- During a foreground turn the row retries; at the boundary the session is
  resumed or cold-started and gets a turn with `metadata.scheduledWake`. A race
  queues the wake as a new turn, never a steer.
- Tracked CLIs need the PTY's provider-specific prompt check plus quiet time;
  an ended CLI resumes first. Untracked shells are not targets.
- One-shots go `scheduled` → `fired` → `completed`; crons record `lastRunAt`
  and re-arm. Terminal rows keep ≤ 7 days / newest 200 finished and newest 200 cancelled.
- Recurring Claude crons expire when Claude says they end: `CronCreate`'s
  `maxAgeMs` (0 means never), else 30 days (Claude Code's lifetime since
  2.1.330). Action crons expire after seven days.

### Schedule controls and summaries

- Chat Info pauses/resumes all of a chat's schedules; DAEX-managed rows have
  Cancel. Settings › AI Features has **Pause all scheduled work**
  (`ai.chat.scheduledWorkPaused`) and an **Active scheduled work** manager.
- CLI: `daex chat scheduled-work create|list|cancel|pause|resume|status`
  (`--in`, `--at`, `--cron [--once]`, `--prompt`). Inside a DAEX chat or tracked
  CLI, `sessionId` defaults to `ADE_CHAT_SESSION_ID`; a bound agent cannot name
  another session.
- Mobile: `chat.createScheduledWork` (owner-only), `setScheduledWorkPaused` and
  `cancelScheduledWork`, each gated on host descriptors.
- Session summaries carry `nextWakeAt` and the live background-task count: Work
  rows read **Working** while background tasks run, **Waiting** with a countdown
  while a wake is armed, **Done** with neither.
- **Accepted sends read Working** at once (`showTurnBeforeRuntime` for cold
  ACP, Muse, Pi, Copilot and OpenCode runtimes); a held send carries
  `turnAcceptedAt` (cleared after `TURN_ACCEPTED_START_TIMEOUT_MS`, 60 s).
- **A message sent while that turn starts steers into it.** The shown turn's
  runtime is not busy yet, so a send or steer waits for the start to settle
  (`waitForTurnShownBeforeRuntime`; after a Stop, until the stopped start has
  finished cancelling), then takes the provider's steer path. A send that never steers queues behind the
  turn in the runner (ACP, Muse and Pi on DAEX's queue, Copilot on its own),
  or is refused back to its sender where an active chat refuses it (Copilot,
  Muse). It never runs alongside the first turn or loses its text.
- **A Stop ends its own message, and the next message is answered once.** A
  Stop turns a Codex start into a shown turn: before Codex has the message, the
  turn ends and Codex gets no request; while Codex takes it, that turn is
  interrupted, and the next message waits until it has ended. The same holds
  for `/review` and a shell command (`!`). Codex answers a shell command with
  no turn id, so DAEX waits up to 30 s for the `turn/started` that names it. After
  a Stop, a message that waits for that start waits 10 s, and then gets a new process.
  Codex accepts an interrupt a moment before the turn ends, so its Stop counts as
  running until that end (`stopStillRuns`). If Codex does not end the turn in 10 s,
  DAEX ends it (`endStoppedCodexTurn`), and the message runs in a new process.
  With no Stop, a second message waits until Codex has the first one (for a `!`
  command: until Codex names its turn; `pendingTurnStarts`), then goes the way of any message to a running turn: into
  that turn with `dispatchMode: "inline"` (the composer's default), else on
  Codex's queue for the next turn. If the first one fails, the second starts its
  own turn. A sender that awaits its start (`awaitDispatch`,
  `awaitBackendDispatch`) never waits here: it is refused before its message shows.
  A Stop, a close or a delete ends this wait at once. A message that waits, for a
  start or for a running Stop, never opens a chat that was closed or deleted
  meanwhile (`chatEndCheck`); a message to a chat that had ended before opens it.
  After a Stop, Claude still sends the rest of the stopped message and one
  `result`, which names the message Claude worked on: the first one or a steer.
  `claudeMessageOwner` keeps both out of the next turn. It holds text with no
  name until Claude says whose it is, for 10 seconds at most. When Claude goes on
  within a second of a `result` (to a steer that interrupted the turn, or by
  itself), the same turn stays open and shows that whole answer. A new message
  waits for a Stop that still runs (`waitForRunningStop`, 10 s at most). So do a
  steer, a wake and a turn that DAEX starts (`runSessionTurn`).
  A Stop while a cloud computer still fetches the provider's sign-in ends the
  message for every agent (`endSendStoppedAtSignIn`).
- Every unattended turn starts with a `Woke on schedule` divider.

### Auto-resume after a usage limit

When a turn dies at a usage limit and the provider published a reset
(Claude's plan-quota snapshot, Codex's `account/rateLimits`, Copilot's
`retryAfterSeconds`, OpenCode's typed limit with `retryAfterMs`, and the reset
Antigravity names in its turn outcome, `antigravityTurnOutcome.ts`),
`chatAutoResumeCoordinator.ts` arms a one-shot at reset + 90 s
(`source: "auto_resume_limit"`, id `auto-resume:<sessionId>`). Others show
`no_reset`. Which providers publish one is the
`PROVIDER_USAGE_LIMIT_RESUME` table in `shared/providerCapabilityTables.ts`.

- **The limit holds the queue:** messages queued behind the limited turn move to
  `usageLimitHeldSteers` (persisted) and go with the next turn. A model or
  account switch clears the hold and sends the queue. A DAEX Free Model holds
  the queue only while a fallback chain's move is due.
- **Limits come only from structured signals** (`rate_limit_event`, result
  error prefixes, Claude "Extra usage: Stop the turn" overage). Assistant text is
  never scanned.
- Stale park state heals on hydration and at the next turn start.
- **One state field:** `AgentChatSessionSummary.usageLimitResume` (`armed`,
  `resuming`, `paused`, `opted_out`, `no_reset`, or absent) drives every client.
  `usageLimitParkedUntil` is a deprecated mirror for old iOS builds.
- Actions (`chat.*`): `updateSession {autoContinueAtUsageLimit}`,
  `resumeUsageLimitNow` (refuses `no_live_usage_limit` / `resume_in_flight`;
  restores the row if dispatch fails), `continueUsageLimitOnAlternate`. A
  chat-bound agent may aim both only at its own chat; the CTO thread (and a
  scout) may also aim them at a chat it started, so `daex chat
  continue-on-account <child>` works from the CTO's shell.
- **Another account:** with `alternateAccount` set (another signed-in Claude
  account with room), Continue on (or Smart balance) copies the provider
  thread to that account's config home (`providerThreadMove.ts`) and continues
  in place; if the thread cannot move, a new chat in the same lane continues.
  Never offered to subagents.
- User activity cancels only this row (sweep at both dispatch commit points),
  never a user's cron. After two arms against distinct resets: `Paused after 2
  tries`.

### A project drive that does not answer

The brain marks a drive that stops answering, and every sync call under it then
fails at once (see
[storage and recovery](../storage-and-recovery/README.md#a-folder-waiting-on-a-permission-prompt)).

- **A message waits** up to `HELD_SEND_LIMIT_MS` (110 s, under every client's own
  limit) before anything of it is written. Messages of a chat keep their order,
  a retry with the same `clientSendId` joins the first copy, and the chat reads
  Working (`turnAcceptedAt`). A Stop, an archive or a shutdown gives the message
  back to its client. At the limit the message stays in the chat with one failed
  turn; Retry sends it. The limit also ends the wait behind a slow message
  before it, and a message sent later still waits for that one.
- **The server waits too** where it reads the drive before the chat does: for an
  agent's message (`adeRpcServer.ts`) and for the CLI's project lookup
  (`projects.add` with `requireRegistered`).
- **Queued messages stay queued**, and scheduled wakes and waits go back to
  their scheduler until the drive answers. No idle agent is stopped meanwhile.
- **Stop works at once**, and reads nothing from the drive first. A loaded chat
  stops its turn; a tracked CLI gets its cancel key, and its queued texts are
  cleared before anything is typed when the drive answers. The Stop's mode also
  decides about waiting messages: a clearing Stop gives all of them back (its
  child chats too), a keeping Stop gives back only the first one, and only when
  no turn runs. A Stop for a turn that is over takes none. A message sent after
  the Stop is not touched.
- **A turn's `done` goes to clients at once.** Its side effects (the parent's
  report, the row's verdict, the fallback chain) and the chat's saved state are
  owed, and run once, in order, when the drive answers. A restart before that
  drops them, and normal recovery closes the turn.
  A Stop that comes before the owed work runs also counts: the chat does not
  move to a fallback model, and the parent's report stays quiet.
- **One failed turn, one `done`.** `chatTurnEndTrace` ties an error to the turn
  its dispatch opened, so an error thrown while a turn's end was written
  finishes that end and never adds a second failed turn.
- **The automatic save** says nothing to the person when the drive failed it;
  it runs once more when the drive answers.
- **A running Claude or Codex agent goes on.** What it sends waits in one line
  for the chat (`storageEventGate.ts`) and is handled once and in order when the
  drive answers, before any waiting message. Codex's notifications, answers and
  process end share the line, and a request gets its full time again after it.
  Claude's reader takes its next message only after the held one, and its
  callbacks wait too (a model-switch hook for 20 s, because Claude Code gives up
  on it after 30 s). With no mark, each event passes in the same call.
- **A Stop during that wait opens the line.** What is held runs at once against
  the silent drive, and the Stop then works as it does without a line: one
  interrupt, one end, and the queue is cleared. If an event was lost, the chat
  says once that a part of the turn is missing. The next turn waits again.
- **Nothing starts because of a Stop.** What the agent waits for before it acts
  (an approval, a question, a DAEX tool) is refused at a Stop, a limit and a
  teardown, and no card appears. For Claude `claudeStopWatch` decides after the
  wait; a background agent that the Stop spared goes on unless its own request
  was withdrawn. A DAEX tool call names no agent, so only a Stop in the same
  silence refuses it, not an older one. Claude's other hooks only record, so they run.
- **The line ends** after 2 minutes of a turn, also of one that Codex began by
  itself, or at 100,000 events or 64 MB that wait at one time (the lines
  of a child thread that no chat owns yet wait in the shared Codex process and
  count too). Answers to
  DAEX's own requests still run, so no request stays open. The events are
  dropped, the agent stops, and the card's title says that a part of the turn is
  missing. An agent that sends nothing, or that is at rest, is not stopped.
- **Every other provider** can still fail a turn that is running when the drive
  stops, with one card.

### Fallback chain per chat

A chat can carry `fallbackChain` (`shared/chatFallbackChain.ts`): an ordered
list of backup models (at most 6) after the chat's own model. At a usage
limit the same chat moves down to the next step that can run, keeping the
conversation, and continues the interrupted task. It never asks and only goes
down. A chat with no chain behaves exactly as before.

**Triggers** (`fallbackChain.triggers`, `AgentChatFallbackTrigger`): which
failures move it. `usage_limit` is always on; the person turns on
`overloaded`, `model_unavailable`, `budget`, `access` (signed out, or the
plan or account does not allow the model) and `cli_missing` per chain, in the
editor's "Move on when…" section, `daex chat fallback set --on …`, or
`chat.setFallbackChain`'s `triggers`. Absent means usage limits only, so a
stored chain without the field behaves as before; a save without `triggers`
keeps the chain's own (an older client can't turn them off). Unknown values
are dropped. The view carries `supportedTriggers` (the host understands
triggers) and `detectableTriggers` (what a provider in this chain can report).
The CTO's old backup list migrates with every trigger on, since that is what
it moved on.

- **Failure hook:** the turn's error is read once, as every failed turn
  already is (`turnFailureKind`: the runtime's category, then the error's
  words), into `fallbackTriggerOfFailure` (`chatFallbackChainEngine.ts`;
  Codex's typed `codexErrorInfo` first), the same classes the CTO's old
  backup list moved on. The turn's `done` with `status: "failed"`
  (`maybeMoveChainOnFailedTurn`) asks `onTurnFailed`, which queues the same
  `kind: "chain"` move a limit does (same continue prompt, supersede, account
  and permission guards) only when the chain has that trigger on and nothing
  else owns the chat (a limit, an account move, a return, a cross-machine
  move). A Stop is `interrupted`, a tool error does not fail the turn, and a
  context overflow, a lost thread, a network blip or a busy thread is no
  trigger. A non-limit failure has no reset: the model it left counts as
  failed for 30 minutes (`limited[].failure`), so a step that fails the same
  way is skipped and the chain cannot loop; a return is planned for then;
  `end: "wait"` retries the chat's model in 30 minutes through the same
  resume arm (`retryAtMs`); `end: "stop"` lets the chat go as a failed turn
  does with no chain. Notice: `Codex GPT-6.2 failed (provider overloaded).
  Continued on Claude Opus 5.`

- **Hook:** `armUsageLimitAutoResume`, the one point every provider's
  structured limit reaches. Rescue order: for Claude, Smart balance's
  same-provider account move first (keeps the model; a failed thread move falls
  to the chain instead of a new chat), then the chain, then the chain's `end`.
  Codex skips Smart balance and moves straight to the chain. The move is a
  `pendingUsageLimitMoves` entry of `kind: "chain"`: it waits for the limited
  turn's `done` (2-minute guard), honours the cross-machine move lock, and runs
  once per limit. A restart mid-wait keeps `fallbackChainState.pendingMove`
  and runs it after hydration. A limit only the error's words name
  (`turnUsageLimitByText`, no structured signal) moves every chat with a
  chain too, whatever provider it is on.
- **The move** (`chatFallbackChainEngine.ts`) goes through the service's one
  session update (MCP refusal, transcript replay on a provider change, runtime
  teardown) with the chain's policy, which keeps the chain, lands a
  cross-provider step on the step's account, and refuses once a newer save or
  a model change overtook the move. A same-provider step on another account
  runs the switch's own checks, then moves the thread (`moveChatToAccount`),
  then switches the model, moving the thread back if that is refused. A move
  overtaken after the switch leaves the new chain's state alone and sends no
  continue; a failure after the switch never arms a resume of the model it
  left. The held queue goes to the new model, else a continue
  prompt; a compaction-only turn sends `/compact` on the same provider and
  nothing on a new one. Notice: `Claude ran out. Continued on Codex GPT-6.2.`
  with the step number and skipped steps in `detail`.
- **Skipped steps** (kept in `fallbackChainState.lastMove.skipped`): unknown
  model; provider not signed in / not installed here (runtime health, CLI
  detection, Claude/Codex account sign-in); the switch refused; the same
  model on the account that just hit the limit; a model this chat left on an
  account at a limit whose reset (or 30 minutes) has not passed
  (`fallbackChainState.limited`, per model). Another model on the same account
  may run (Claude limits per model); if it is limited at once, the chain moves
  further down on that limit. Steps only go down, so it cannot loop.
- **Saved on a paused chat:** a non-empty chain saved while a limit is live
  (`armed`, `paused`, `no_reset`, `opted_out`; no turn or move running) moves
  the chat now and cancels the armed resume; with no step that can run, the
  pause stays exactly as it was.
- **Editing keeps the place:** a chat on a step the edited chain still lists
  keeps `origin` and `returnAt` (dropped when return is turned off) at the
  step's new index; it resets only when that step is gone.
- **End:** `wait` arms today's auto-resume; `stop` records the limit as
  `opted_out` (nothing armed; the person turns auto-resume on or switches).
- **A chat that reports back** (`spawnKind: "subagent"`): while its chain move
  still owns a failed turn, the parent's report is held
  (`fallbackChainHeldReportTurnId`), never "failed" mid-move: it is dropped
  when the chain's next turn starts and that turn reports, or sent once
  (`releaseFallbackChainHeldReport` through the engine's `onChainMoveSettled`)
  when the move settles without continuing — no step left, a failed or
  superseded move, a dropped queue, or the child ending.
- **Return:** with `returnWhenReset`, the next send after the left model's
  reset (30 minutes when unknown) starts on it again, only between turns and
  never while a limit holds the chat. A person's account switch drops the
  planned return.
- **A model change by a person or an agent removes the chain:**
  `updateSession` returns `fallbackChainRemoved` (the old chain), emits one
  quiet notice, and `daex chat update --model … --text` prints the same line.
  Effort-only updates, account switches, and the chain's own moves keep it.
- Not on side chats (`fallbackChainUnsupportedReason`, the one rule the
  host, the chat view and the session menu use) or provider CLIs in a
  terminal. A chat that reports back to another chat carries its own chain,
  but never an ADE Free Model step (`fallbackStepModelRefusal`: refused on
  save, skipped at run time — a free model runs only in a chat of its own).
  Don't continue does not stop the chain (as with Smart balance); a `wait` end
  then records the limit as `opted_out`, as the ordinary arm does.
- **The CTO** carries a chain like any chat (its settings' Fallback chain
  opens the same editor; the CTO chat shows the same mark). Its steps must be
  on `CTO_LIVE_REDIRECT_PROVIDERS` (`fallbackStepProviderRefusal`: refused on
  save, skipped at run time, `allowedStepProviders` filters the editor's
  picker). A main-model change in CTO settings is a model change and removes
  the chain (the page asks first); a thinking-level change, or one made while
  the chain has the CTO on a step, keeps it. Making the step it is on the
  main model keeps the thread there, drops that step (same model and account)
  from the chain and starts the chain from the top. See the CTO doc for the
  migration of its old backup list.
- **Other machines:** a cross-machine move that keeps the model carries the
  chain in the capsule (`fallbackChain`). A named account travels by its email
  (`accountLabel`) and maps to the account with that email on the destination;
  with none it points at a missing account (`missingFallbackAccountId`), so
  the step skips there. A chat on a backup also carries its place
  (`fallbackPlace`: the step, the model it left with that account's email,
  the planned return), so it keeps going down and still goes back; the limits
  it saw stay behind.
- Named-account steps carry `accountLabel` (`providerAccountDisplayName`,
  never the raw id), filled by the host when the chain is saved or arrives,
  so clients need no lookup and keep no cache of account names.
- Actions: `chat.getFallbackChain`, `chat.setFallbackChain` (mesh scope: an
  agent's own chat by default; actor-stamped, so an agent's chain may not
  name a step the agent could not switch the chat to itself under its
  permission ceiling). Preload `agentChat.getFallbackChain` /
  `setFallbackChain` take the chat's `pin`. CLI: `daex chat fallback
  show|set|clear`. DAEX MCP: through the command tool (`chat fallback show`,
  and `chat fallback [session]` with no verb, are read-only; `set` / `clear`
  need full access).

| Provider | Can fall from | Can fall to | Account rule |
|---|---|---|---|
| Claude | yes (`rate_limit_event`, result errors) | yes | account or most room |
| Codex | yes (usage-limit error, `account/rateLimits`) | yes | same workspace, no automatic account switching |
| Cursor | yes (SDK rate-limit / out-of-usage) | yes | no |
| OpenCode | yes (`openCodeUsageLimit`, 429) | yes | no |
| Copilot | yes (SDK `rate_limit`) | yes | no |
| Droid | yes (thrown 429 / rate-limit, no reset) | yes | no |
| Antigravity | yes (ACP turn outcome) | yes | no |
| Pi, Muse | no structured signal | yes | no |
| Qwen, Kimi, Grok, Devin | no usage-limit signal | yes | no |

Other triggers by provider. Every provider's failed turn reaches
`commitChatEvent` as an error event, and one classifier reads it:
the runtime's category (`classifyProviderHostError`, agentChatService.ts
~8523; auth at ~8612), the CLI decoration (`agent_cli_missing` /
`agent_cli_auth`, ~25173, from `classifyAgentCliError`,
`ade-cli/src/services/agentRegistry.ts:324`), then the error's words
(`TEXT_KINDS`, `agentTurnProductAnalytics.ts`: permission/plan 504–509,
budget 518, model 521, overloaded 524; plan refusals in
`shared/providerAccountRefusal.ts`). So the text-read triggers work for any
provider whose error says so; "words" below means only that.

| Provider | overloaded | model_unavailable | budget | access | cli_missing |
|---|---|---|---|---|---|
| Claude | words (API 529 "Overloaded", 5xx in the result error) | words | words | sign-in category + words | yes (Claude Code executable not found) |
| Codex | typed `serverOverloaded` / `internalServerError` / `policyCapacityUnavailable` (~47765, `CODEX_ERROR_TRIGGERS`) | typed `modelNotFound` | typed API and gateway spend limits | typed `unauthorized` + words | yes (app-server spawn) |
| Cursor | SDK `network` kind refined by words (`cursorSdkEventMapper.ts:762`) | words | words | SDK `auth` kind | no (runs in DAEX's SDK worker) |
| OpenCode | words | words | words | auth category (~33962) | yes (its server binary) |
| Copilot | 5xx as `network`, refined by words (`copilotSdkEventMapper.ts:80`) | words | typed `quota` → budget | typed `authentication` / `authorization`; `policy` → plan | yes |
| Droid | words (`droidSdkEventMapper.ts:592`) | words | words | words | yes |
| Pi | words (`piSdkEventMapper.ts:194`) | words | words | `agent_cli_auth` (piSdkEventMapper.ts:387) | no (SDK worker) |
| Muse | words | words | words | words | yes |
| Qwen, Grok, Devin | words (ACP error, `emitAcpTurnFailure` ~39994) | words | words (Grok's 402 "run out of credits") | ACP auth match + words | yes |
| Kimi, Antigravity | words (ACP) | words | words | plan refusal (`PLAN_WIDE_REFUSAL_LABELS`) + auth | yes |

### Goals

One concept, one card, one set of actions for every provider that has goals.
DAEX owns the record and the UI; the vendor's goal mechanism is the engine.

- **Record:** `ChatGoal` in `shared/chatGoals.ts`: objective, status
  (`active`, `paused`, `reached`, `blocked`, `cleared`), `updatedAt`,
  `statusReported`, and the provider's extras when it sends them (tokens,
  elapsed, Claude's checks and last reason, Muse's percent and current work,
  the provider's own status word).
- **Events:** `goal_updated` / `goal_cleared`. Codex, Claude and Copilot still
  write `codex_goal_*` / `claude_goal_*` (the iPhone and older desktops read
  them), and saved transcripts keep them, so every reader folds all of them
  through `reduceChatGoalEvent` / `chatGoalFromEvents` / `chatGoalFromSnapshot`.
  Muse wrote `codex_goal_*` before; it now writes the concept events.
- **Actions:** `chat.setGoal`, `editGoal`, `pauseGoal`, `resumeGoal`,
  `clearGoal` (`AgentChatGoalArgs`). Each takes the chat's pin
  (`window.ade.agentChat.goal.*` → `callPinnedOrBoundRuntimeActionOr`), is
  allowlisted and actor-stamped, and has a sync command of the same name for
  the phone. The brain refuses an op the profile does not offer. `daex chat
  goal` uses them; `--status blocked|complete` stays Codex's
  `setCodexGoalStatus`.
- **Card:** `GoalCard` at the top of the actions drawer while a goal is live,
  and `GoalFooterRow` in the drawer footer beside Side chat and Fallback chain
  when no goal is set. The profile's `goals` row (`GoalControls`: `edit`,
  `pauseResume`, `clear`, `markOutcome`, `betweenTurns`, `status`) decides each
  control; no provider names. A `betweenTurns` provider's controls lock while a
  turn runs. A `status: "sent"` provider shows what DAEX sent and says its
  status isn't reported.

| Provider | Engine | Card |
|---|---|---|
| Codex | App-server `thread/goal/set`, `get`, `clear` | Set, edit, pause/resume, mark blocked/reached, clear; any time |
| Claude | `/goal <condition>` / `/goal clear`; DAEX also tracks it (`noteClaudeGoalCommand`, `settleClaudeGoalOnTurnEnd`) because `active_goal` is unreliable | Set, edit, clear; between turns |
| Copilot | `/goal` in Autopilot, settled by `session.task_complete` ([Copilot doc](copilot-sdk-provider.md#goals-goal)) | Set, edit, clear; between turns |
| Muse | MSP `goal/set`, `edit`, `pause`, `resume`, `clear`; `session/goalChanged` carries the whole goal | Set, edit, pause/resume, clear; any time |
| OpenCode | 2.4's goal plugin: `/goal <objective>\|pause\|resume\|clear` through `client.session.command` (only when OpenCode lists `goal`); status from `opencode.goal` `get` (reopen, after a gap) and its `rpc.opencode.goal.changed` event (`applyOpenCodeGoal`) | Set, edit (a new goal), pause/resume, clear; any time (during a turn straight to the command endpoint, `delivery: "queue"`) |
| Qwen | ACP `goal` command; `qwen/notify/session/goal-changed` carries only the session id | Set, edit, pause/resume, clear; between turns; status not reported |
| Grok | ACP `goal` command (`<objective>\|pause\|resume\|clear`), when goal mode is on | Set, edit, pause/resume, clear; between turns; status not reported |
| Devin | ACP `goal` command (`<objective>\|resume\|clear`) | Set, edit, clear; between turns; status not reported |
| Antigravity | `/goal <objective>` over ACP | Set only; status not reported |
| Cursor | A prompt asking the model to call its `create_goal` / `update_goal` tools (`goalRequestPrompt`, profile `askModel`); status read from the local agent's latest checkpoint (`goalState`) after each run | Set, edit (clear-and-create), pause/resume, clear; between turns; local runs only |
| Kimi, Pi, Droid | none | No card; the profile says why |

For `status: "sent"` providers the `/goal ...` message is the record
(`noteSentGoalCommand`): typed in the composer or sent by the card, it is the
same message.

Cursor (@cursor/sdk 1.5.5) has no client goal call, and its stream drops the
goal tool calls, so the worker reads `checkpointStore.loadLatest(agentId)`
after each local run (`cursorSdkGoalFromCheckpoint`, one local store read per
turn end, 2 s cap) and puts the reading on `run_result.goal`;
`applyCursorSdkGoal` settles the card. Cursor offers the goal tools and
continues a goal after a turn only under its server gate
`agent_goal_continuation`. With the gate off the model creates no goal: the
card keeps the goal as "sent" and the chat posts one notice saying Cursor won't
keep working on it. Cursor Cloud runs report no goal.

The goal shows first in the actions drawer and as a Work-row glyph
(`projectActiveGoal`, every provider). Reached or blocked goals post
`goal_reached` / `goal_blocked` notices, a phone push and an OS notification.

### Waits

- `daex chat wait <session> --for …` long-polls `chat.waitFor` (≤ 25 s per poll;
  `chatWaitTargetMatches` in `shared/chatWait.ts`). A chat waiting on a
  user-only card answers `waitingOnUser` (exit 1).
- **Durable waits** (`chat.armWait`, `daex chat wait <ids…> --async [--any]`,
  CTO `waitForChats`) wake the caller when targets reach the state or after the
  timeout (24 h default). Persisted in `agent-chat:waiters:v1`
  (`chatWaitRegistry.ts`). A target waiting on the user is reported once per
  card. `daex chat waits`, `daex chat wait --cancel <id>`.
- `daex chat send <B> --after <A>` sends B's prompt once A is idle.
- Long Claude MCP calls and subagents move to Background after 2 min
  (`CLAUDE_AUTO_BACKGROUND_TASKS`) and wake the agent when done. A running
  Bash/PowerShell call moves on request: **Run in background** /
  `chat.backgroundCommand` ([composer doc](composer-and-ui.md#run-in-background-claude)).
- `chat.holdBackgroundWork` / `daex chat wait --background`: rows show
  **Background work ×N**; `daex chat status` reports `WAITING`. Claude and
  OpenCode wake their agent themselves; for Codex DAEX re-reads held terminals
  every 15 s.

### Restart agent session

Stops the provider process and keeps the conversation; the next message starts
a fresh process on the same thread (picking up new skills, MCP and
instructions). Entry points: session menu, palette, `daex chat restart
[<session>] [--stop | --after-turn]`, `chat.restartSession`. An agent's bare
`daex chat restart` restarts its own chat after the turn. A running turn is
never stopped silently. Lost background work is reported (below).

### Background work lost with the agent process

Background subagents, workflows and shells live inside the provider process.

- **Spared first:** DAEX does not end a Claude process that runs awaited
  background work (`claudeHasAwaitedBackgroundWorkload`) for idle sweeps,
  budgets or settings changes; resets wait (`pendingSessionReset`) and the
  summary's `pendingSettingsAfterBackground` shows "Settings pending". Effort
  changes go to the live query first (`applyClaudeReasoningEffortLive`).
- `reasoningEffortChange` (`{ current, next, appliesAfter }`) shows an effort
  the running work has not taken yet, for every provider.
- **Told when lost anyway:** every Claude path that ends the process runs
  `reportLostBackgroundWork`: a warning notice, a note for the next prompt
  (`pendingRestartNote`), and one wake (`BACKGROUND_WORK_LOST_RESUME_PROMPT`)
  when the chat had ended its turn waiting on that work. User stops only tell.

### Continue chats after restarts

**Continue chats after restarts** (Settings → Chat › Restarts, default on) is a
per-machine value in `~/.ade/continue-after-restart.json`
(`continueAfterRestartStore.ts`; `ai.getContinueAfterRestart` /
`ai.setContinueAfterRestart` with the machine's pin). `continueAfterRestartHold`
decides for every restart kind.

- **Chats:** `recoverDetachedChatAfterRestart` closes the orphaned turn and arms
  one durable continue row (`armRestartResume`). Only chats active within 6 h
  (`RESTART_RESUME_MAX_AGE_MS`); archived chats stay asleep; a chat at rest
  resumes only if the restart stopped background work it waited on.
- **Managed subagents:** the parent hears one report for a cut-off turn. The
  "stopped" report is held and saved (`restartHeldStopTurnId`) until the next
  turn starts, which reports instead. A continue that is paused, cancelled,
  refused or never armed sends it (`reportRestartContinueEnded`). A Stop of
  the child also cancels its waiting continue.
- **Startup report pass** (`restartStoppedReportPass.ts`): tells a live Lead of
  the cut-off children nothing continues (continuing off, too old, past the
  sweep's bounds). It arms nothing. Selection is by saved state (`openTurn`),
  not age, so chats cut off by an older version stay as they are. A stopped
  Lead is told after its next completed turn. Reports marked `restartCut`
  gather into one wake per wave.
  For a recorded parent in another project or on another computer the outbox
  carries the stop with `startupReport` + `routeQuietly`, and the parent's side
  decides (`deliverStartupReport`): a live Lead is woken, a stopped one answers
  `pending`, any other parent gets only the closed card. The sender drops the
  mark when the child worked again, moved, or changed its parent
  (`startupReportStands`). An older receiver stays quiet, and a sleeping cloud
  computer is not woken for it.
- **Updates:** `armUpdateResume` continues each chat at work; the desktop
  retries unarmed chats at 15 s, 60 s, 3 min, 10 min.
- **Tracked agent CLIs** (`cliReopenAfterRestart.ts`): a planned stop saves open
  CLIs to `.ade/cache/reopen-cli-after-restart.<pid>.json`; a crash is
  reconstructed from session rows of dead owners
  (`findCliSessionsCutOffByCrash`). Each reopen claims once per session and
  owner, at most `MAX_CONSECUTIVE_RESTART_RESUMES` in a row, none in a restart
  loop. A reopened CLI resumes at its prompt. It gets one restart message only
  when it was not idle (`cliRestartMessage`): a continue when its turn or its
  background agents ran, a "what happened" note when it waited on the person
  or only its output looked like a turn. An idle CLI reopens silently.
  For a CLI waiting for sign-in, the owner-only reopen file keeps the
  undelivered opening prompt with secrets redacted. The CLI can reopen
  without a provider conversation ID. After sign-in it receives the held
  prompt once, without an extra restart message.
- The rows of the work a restart stopped close in the same step as the notice
  that says so. When only an agent's process ends (idle cleanup, a crash, a
  model switch), `createChatProcessRows` closes the rows that process had open,
  for every provider (`chatProcessRows.ts`); a chat at rest then says what it
  lost and tells the agent with its next turn. Nothing here closes a helper
  chat on another machine (its own machine reports its end) or the helpers of a
  Cursor Cloud or Devin Cloud chat (the provider says when they end). When
  DAEX was away for that, a Cursor Cloud helper is closed as ended with its run
  and no outcome is claimed: Cursor's record of a run names no helper.
- Entry points all go through `runRestartRecoveryIfPending`: the stale-run sweep
  (5 s after start, then every minute), load/startup for `detached` rows, and a
  turn start.
- **After a crash:** each brain keeps a run record
  (`runtime/brain-run/<endpoint>.json`, `brainUnplannedRestart.ts`); projects
  with a running turn are listed in `runtime/live-turns/`
  (`liveTurnProjects.ts`) and reopened one at a time.
  `getRuntimeStatus.lastUnplannedRestart` feeds `BrainRestartNotice`.
- The model always learns what the restart stopped through a one-time note
  (`buildRestartNote`, `pendingRestartNote`, prefixed by
  `consumePendingTurnContextPrefix`). `queueAgentNote` / `queueNoteForNextTurn`
  use the same channel for other host notes (DAEX Cloud memory guard, size
  approvals).

### Codex reset credits

A reset credit clears an account's rate-limit windows (not the billing
balance). Credits come from `account/rateLimits/read`
(`rateLimitResetCredits`, `status: "available"`); DAEX probes each Codex account
home at most every 15 min. Spending (`usage.consumeResetCredit`) is single-flight
with a kept idempotency key (`shared/usageResetCredit.ts`). A rate-limited Codex
turn with a credit posts `reset_credit_available` with **Use reset**.

## Codex models and runtime

DAEX pins Codex app-server 0.180.0 (`@openai/codex` in
`apps/desktop/package.json`) for chats and terminals. New Codex chats default to
the model the manifest names (`defaults.providers.codex` in
`shared/model-manifest.json`, currently GPT-6.3 Astra). Codex realtime voice
writes the selected voice via `account/voiceSettings/write` on app-server
0.174+ (omitting `voice` from `thread/realtime/start`) and falls back to the
legacy `voice` parameter on older servers. The registry records a model's
maximum context; the running thread's reported limit is authoritative. See
[agent routing](agent-routing.md#codex-thread-behavior).

## Key concepts

### Claude Agent SDK pipeline

- `@anthropic-ai/claude-agent-sdk` is pinned exactly (0.3.358 in
  `apps/desktop/package.json` and `apps/ade-cli/package.json`). Each chat owns a
  `ClaudeQuery` fed by a `ClaudeInputPump` (`claudeInputPump.ts`) into
  `query.streamInput`; warmup uses `startup()`.
- Managed Claude binaries receive inline settings during initialization.
  When Auto mode cannot run its check, interactive chats ask for one-time
  approval. An agent or a saved grant cannot approve that call. Unattended
  turns refuse it. Existing policy denials still apply.
- Plugins use `pluginDelivery: "initialize"` for DAEX's binary (keeps Windows
  command lines short); `plugins_applied: false` logs
  `agent_chat.claude_plugins_ignored`. `claudeSubprocessReaper.ts` reaps
  children at shutdown, and the next start reaps what a crashed brain left. On
  Windows a brain crash ends Claude but not what Claude started, so 30 seconds
  after that start it also stops the dead Claude's own children, found by parent
  pid and start time (`killOrphansOfDeadWindowsProcesses`). A child counts only
  if it started before that brain was dead at the latest (`crashedBrain`: one
  missed heartbeat or process registry beat, never after this start), because
  Windows gives the pid out again. With no such beat DAEX stops nothing. The
  chat's wakes and its continue wait for that (`stopsLeftoversOf`), and the note
  for its next turn says that DAEX stops them.
- Hook events, progress summaries, prompt suggestions, file checkpointing and
  all skills are on. Retry/refusal/notification events become `system_notice`
  rows; `TaskCreate`/`TaskUpdate` become `todo_update`.
- **Turn end** is the SDK's `session_state_changed` idle event (after
  `heldBackResult` flushes); no time-based idle watchdog.
- **Stop modes:** `stop_and_clear` uses interrupt with `cancel_queued: true`
  when advertised, else per-message `cancelAsyncMessage`; `stop_only` keeps
  queue and background jobs; `*_and_background` also stops subagents.
- **Background exemption:** live background tasks and subagents protect the
  query from idle and budget eviction, up to 3 h of total silence
  (`RUNTIME_WORKLOAD_EXEMPTION_MAX_SILENCE_MS` = `SESSION_STALE_AFTER_MS`).
- Launch pins `CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH=3` and
  `CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS=20`. Settings follow
  [Provider config ownership](agent-routing.md#provider-config-ownership).
- SessionStore is read only for resume-time repair and the on-demand
  `ade.agentChat.getMainTranscript`; DAEX envelopes are the render backend.

### Providers and subagents

- Each provider has an adapter (see [agent routing](agent-routing.md#supported-providers)).
  Worker SDK adapters (Cursor, Droid, Pi, Copilot) run in forked workers over
  JSON lines; DAEX owns permissions, hooks, ask-user and the system prompt.
- **A parent's terminal event never proves every child stopped:** Codex
  children settle on their own `turn/completed`; OpenCode on the child's
  execution events; Cursor on the `Task` tool result; Droid on
  `mission_worker_completed`.
- **Delegation routing:** a short-lived child whose result belongs in the same
  thread uses the provider's native subagent tool (Claude `Agent`/`Task`, Codex
  collaboration, Cursor task, Droid workers, OpenCode `task`). Pi has none, so
  it uses a DAEX `--type subagent` chat. DAEX child chats are for durable
  transcripts, scheduling, cross-provider work or separate permissions. The
  runtime prompt and the `daex-cli-control-plane` skill carry this rule.
- **Lane-scoped:** every session has a `laneId`; `resolveLaneLaunchContext`
  resolves the cwd. Edits stay inside the lane worktree; read-only inspection
  elsewhere is allowed.
- **Identity sessions** (`identityKey: "cto"`) are left out of the Work list,
  and so are side chats. When the chat summary read fails, both lists
  (`session.list` and the phone and web `work.listSessions`) check each chat
  row by id (`chatRowsHiddenAfterFailedRead`). A row stays listed unless its
  check finds an identity session or a side chat; a row whose check fails
  also stays. A read by id (`sessions.get`, `work.getSession`) still answers
  for both, so that row carries `identityKey`, `botId` or
  `sideChatParentSessionId`. Code that builds a list from by-id reads must drop
  such a row (`isHiddenFromWork`); Work opens the chat's own page instead
  (`hiddenChatRedirect`).

### Audio, video and PDF attachments

The composer takes audio, video and PDF files for every provider; they show
as tiles beside the image tiles (`MediaAttachmentTile`, thumbnails made in the
renderer by `mediaAttachmentThumbnails.ts` for files up to 25 MB, 15 MB for a
PDF, and a waveform only for recordings up to 5 minutes; the phone has its own
tiles in `WorkChatMediaTile.swift`). The kind and
MIME type come from `shared/attachmentMedia.ts`. A file goes inline only when
the model takes that kind natively, its bytes match the kind, it is 10 MB or
less, and the message holds no more than 20 MB of inline media as base64
(`decideMediaInline`; OpenCode checks the same in `openCodeMediaFiles`). A
Claude or Droid PDF must also fit the session's retained-media budget
(`readRetainedPdf`, reset on compaction). Every other file goes as a path hint
that names the type and the reason, so the agent opens it with its own tools.
A message with inline audio also names its path. A media file is never dropped.

| Provider | PDF | Audio | Video |
|---|---|---|---|
| Claude | `document` block | path | path |
| ACP (Antigravity 1.5.27+) | resource blob | `audio` block | resource blob |
| ACP (Qwen, any agent with `promptCapabilities.audio`) | path | `audio` block | path |
| Droid on a Claude model | native `files` document | path | path |
| Copilot | Copilot's own file attachment | `blob` in WAV, MP3, M4A, OGG or WebM, for every model: Copilot reports no audio flag, and its runtime passes the sound to a model that takes it (GPT-6.3 Astra) and leaves it out for the rest (`copilotAudioDecision`) | path |
| OpenCode | file part when the model lists `pdf` (or OpenCode never reported its inputs) | file part when the model lists `audio` and its route carries it (`openCodeAudioTypes`): OpenAI and Azure Responses (WAV, MP3, M4A, OGG), Meta (WAV, MP3), Gemini (those four, AAC, AIFF, FLAC); else path | path (OpenCode 2.4.3 dropped video without a word; which 2.6 routes send it is not checked) |
| Muse | path | path | `media/upload` (MP4, MOV) |
| Codex | path | `localAudio` on audio-capable models (e.g. GPT-6.3 Astra) for WAV, MP3, M4A, OGG and WebM up to 50 MB, else path hint | path |
| Cursor, Pi, other ACP agents | path | path | path |

OpenCode blocks audio on every other API and tells the model it cannot read
the file, also for a model that lists audio (the free MiMo on
`openai-compatible`), so the model's list alone is not enough. It trusts a
file's bytes over its name: WebM, and an M4A without the `M4A ` brand, are video
to it and stay a path.

ACP has a capability flag for audio only, so video and PDF go inline only for
a dialect that lists them in `embeddedMediaKinds`. An agent that refuses a
media prompt with -32602 gets the same prompt once more with path hints
(`AcpPromptArgs.pathOnlyBlocks`); the turn had not started.

### Plan handoff

A Codex plan approval can be implemented here (default) or in a new chat
(**Implement in a new chat**, or `daex chat respond <session> --new-chat`, a
person only). The new chat gets the source's lane, model and account, full-auto
access unless a host permission policy owns approvals, and the plan as its first
message. Its id is reserved on disk first, so retries reopen the same chat; one
plan card takes one answer at a time (`codexPlanHandoff.ts`).

### Codex permission switches

Codex takes approval/sandbox changes at thread or turn start. Switching a live
session to Full Auto also resolves pending requests confined to the lane.
When Codex names a file request's changes, Full Auto checks every path from
the matching thread, turn and item, both ends of a move included. A grant root
is binding, and a list this build cannot read whole still needs approval and is
never remembered as a chat-wide grant. In modes that ask, “Allow for this
chat” covers the requested root or the same set of files.

### Thread comments

The chat's host owns the comment list (`threadCommentService.ts`). Clients get it
with `chat.openBundle` (`includeThreadComments`), in each `chat_subscribe` answer
(snapshot and resume), and in `session_meta_updated`. An older host omits the
field; the client then reads `chat.listThreadComments`.

A comment, edit, tick or delete shows at once and waits in an outbox on the
device until the host answers:

| Part | Desktop and web (`renderer/components/chat/`) | iPhone |
| --- | --- | --- |
| What shows: host list plus unconfirmed work | `threadCommentsState.ts` | `SyncService+ThreadComments.swift` |
| Outbox, kept over a restart | `threadCommentsOutbox.ts` (`localStorage`, shared by all windows) | the same file (`UserDefaults`) |
| Sending and retries | `threadCommentsSync.ts` | the same file |
| What a send takes | `threadCommentsSend.ts` | the same file |
| Kept while a DAEX Cloud computer rests | `threadCommentsHeldOnDevice.ts` | the outbox |

- **`clientId` is the comment's identity.** It stays the same before and after the
  host saves the comment, and a repeated create returns the first copy.
  `session_meta_updated` can arrive before the create's own answer.
- **A retry never wakes a computer.** Only a send does.
- **A send waits for its own comments only.** When one cannot reach the host,
  nothing is sent. The send names every host copy the person does not see as
  going with it in `excludeThreadCommentClientIds`. An untick or delete of a
  comment the host has no `clientId` for (an older host) can't be named, so it
  must land first.
- **A tick approves the text the owner saw.** Ticking a guest's comment sends
  `expectedRevision`; the host refuses it when the guest edited the text since.
  A send whose ticked guest comment changed stops, and the owner reviews it.
- **A send with comments that wakes a DAEX Cloud computer reads the list again
  first.** The list shown is from before the sleep, and the host skips a changed
  comment without a word. Desktop and web read it for each such send to a cloud
  computer, since one can fall asleep unnoticed. When the read fails nothing is sent, and the next send owes it
  (`threadCommentsUnread` on desktop and web, `unreadSinceWake` on iPhone).
- **Only a full host list settles pending work.** One write's answer changes that
  one comment, and never counts as having read the list.
- **A refusal stays on the comment** (Retry and Discard for a new one). It never
  holds back a later send.
- A lane-sharing guest has no outbox: a change shows at once, and a failed one
  goes back.

### Steer queue

Follow-ups during a turn can be staged (cap `MAX_PENDING_STEERS`, 10). Composer
modes per provider are in
[composer-and-ui.md](composer-and-ui.md#staged-messages-and-sending-during-a-turn).

- **Claude:** **Send during turn** (`priority: "next"`) and **Interrupt & send**
  (`priority: "now"`), both `shouldQuery: true`. A person's interrupt carries
  `origin: { kind: "human" }` (`sentByUser`), so Claude Code detaches a running
  Bash or web fetch; DAEX keeps the row running
  (`ClaudeRuntime.detachedToolCalls`) and settles it from the later
  `<task-notification>`.
- **Cursor:** `Run.steer()` inline, local and Cursor Cloud (SDK 1.5.2 steers a
  cloud run by its id, `steerRun`); **Interrupt & continue** stops with
  `stop_only` + `preserveQueuedSteersOnInterrupt` and sends the message as the
  next turn. A cloud account without cloud steering (`FeatureUnavailableError`)
  refuses, and the message is staged with the fallback notice; a steer the
  server turns into a queued follow-up run is cancelled and staged the same way.
- **Droid and Pi:** **Interrupt & continue** (DAEX's engine, `replaceRunningTurn`
  with `stop_and_clear`): Droid's `interruptSession` or Pi's abort, a wait for
  the run to end (Pi is not a hosted-turn provider, so the settle wait reads its
  runtime's `busy` / `activeTurnId`), then the message as the next turn on the
  same session. Pi's abort drops Pi's own staged steers, as Stop does. Droid
  also has **Send during turn**: the worker's `steer` calls droid-sdk 0.11
  `addUserMessage({ queuePlacement: "end_of_turn" })`, which Droid's daemon
  folds into the running loop; a refusal stages the message instead, and so
  does a message with files or attached chips (that call takes words only). Droid's
  `/compact` (`compact()`) and file rewind (`getRewindInfo` / `rewind`, keyed by
  the turn prompt's Droid id in `rewindPointIds`) both move the chat to the new
  session Droid returns (`adoptDroidReplacementSession`), and Stop's background
  choice kills the processes Droid's `background_processes_changed` snapshots
  name. OpenCode's file rewind is `session.revert.stage` then `commit`, to the
  message id `session.prompt` answered. None is checked in a live turn yet.
- **Devin and Grok** (ACP, `dialect.midTurnMessage`, partial): Devin gets a
  concurrent `session/prompt` that joins the running turn when `initialize`
  advertises `cognition.ai/midTurnPrompts` (Devin's own SDK does the same); a
  refusal that arrives later puts the message back on the queue. Grok gets its
  undocumented `_x.ai/interject { sessionId, text }`; any error stages the
  message, and "method not found" stops the tries for the chat. Antigravity
  gets a concurrent `session/prompt` too (agy 1.5.0 added "steering a running
  turn by sending another prompt"; it advertises nothing, so it is always
  tried, and a refusal stages the message). None is checked in a live turn
  yet. Qwen and Kimi stay queue-only.
- `steer()` returns `{ steerId, queued, reason?: "queue_full" }`. Immediate
  modes are one atomic call. Each steer settles once (`settledSteerIds`).
- **A queued message sent at the turn boundary** (`deliverNextQueuedSteer`)
  writes "Delivering your queued message…", then its turn writes the message on
  the steer's id as `delivered` (every provider through its turn's `steerId`;
  Muse stamps its own turn id). Its `queued` row settles, its bubble moves to
  that turn and reads "Sent after turn", and the notice hides once the row
  follows it (`dropDeliveredSteerNotices`; an older host's row with no steer
  id: `idlessDeliveredNoticeSteerIds`; iOS `workDeliveredQueueNoticeIds`). A
  turn end first means the delivery failed, and the notice stays. `userMessageOpensOwnTurn` (`shared/chatTranscript.ts`)
  says whether a message opened its own turn, for retry, rerun and the MCP turn
  trigger: a `delivered` row inside a turn opened earlier is a mid-turn
  command (Codex's `!` shell).
- **The CTO thread's queue cap is zero:** deliveries without a mode use the
  provider's first non-queue mode; the CTO runs only on
  `CTO_LIVE_REDIRECT_PROVIDERS` (`shared/types/chat.ts`).
- `sendMessage({ routeActiveToSteer })` turns a phone's mid-turn `chat.send` into
  a steer ([remote commands](../sync-and-multi-device/remote-commands.md)). Any
  send of a person (`sentByUser`) goes the same way with no option, and so does a
  message of the account's queue: the window may not know the turn, because the
  phone or a second window began it. `/compact` is refused there, and the window
  steers it. A sender that awaits its own turn is refused as before. A send of an
  automation, a wake or a handoff keeps its own way.
- `ade.agentChat.stopTask({ sessionId, taskId })` stops one task, and
  `messageSubagent` messages one helper; both are pinned to the chat's machine.
  The Subagents panel shows Stop where the profile's `stop.perTask` is offered
  (Claude, OpenCode, Muse, Copilot `tasks.cancel`, Droid mission workers
  `killWorkerSession`, Grok `_x.ai/subagent/cancel`) and Message where
  `subagents.canMessage` is (Muse, Copilot `tasks.sendMessage`).

### Inline agent download and the sign-in card

When a chat's provider is not downloaded or signed out, the error carries an
`agentCli` payload (`classifyAgentCliError`,
`apps/ade-cli/src/services/agentRegistry.ts`).

- **Missing:** `AgentCliAuthCard` with Download/Retry for the pinned copy on the
  chat's machine, then **Retry turn**.
- **Signed out:** a quiet `ProviderSignInReceipt` line plus
  `ProviderSignInComposer` above the prompt box. Before a send, a strip says
  "<Provider> isn't signed in on <machine>" with **Sign in**.
- One tap runs the provider's sign-in **on the chat's machine** (the composer's
  pin):

  | Flow | Providers |
  |---|---|
  | `providerInstances.login*` | Claude, Codex |
  | `ai.cliLogin*` | Copilot, Grok, Kimi, Droid, Muse, Devin |
  | `ai.antigravitySignIn*` | Antigravity |
  | Cursor's own login | Cursor |
  | Settings page on that machine | Qwen, OpenCode, Pi |

  On success the stopped turn is resent (`resendLastUserMessage(…, {
  afterSignIn: true })`). See
  [Agents](../agents/README.md#agent-download--auth-from-chat).
- **Send is off until the provider is signed in** (`sendBlockedReason` "Sign in
  to <provider> first"); text stays. Skipped for DAEX Cloud, Cursor Cloud, Devin
  and CLI drafts (`draftSkipsLocalSignIn`). `/login`, Claude `/usage` and
  `/context`, and some Codex commands stay exempt (`sendBlockExempt`). Status
  refreshes on sign-in success, Settings cache invalidation, or window focus
  (≤ every 15 s), never on a timer.
- Signed-out models stay listed and selectable with **Sign in**; only other
  reasons dim a row.
- **Claude 401 fast-fail:** a definitive auth signal ends the turn
  (`failClaudeTurnUnauthenticated`, `CLAUDE_RUNTIME_AUTH_ERROR`). The first
  sign-in `api_retry` of a turn is not one: Claude Code refreshes a token that
  ran out and sends the request again, so only a second one in the same turn,
  a failed refresh, or an auth error result ends it. On macOS DAEX
  checks only the Keychain item attributes (`probeClaudeKeychainLogin`). An unanswering
  keychain retries once after 15 s rather than showing a sign-out.

### Work draft launches and draft persistence

Renderer launch chains, jobs and project-switch safety are in
[composer-and-ui.md](composer-and-ui.md#parallel-and-auto-create-launches).
Composer drafts are saved to `localStorage` (`ade.chat.composerDraft.v1`) 350 ms
after a change (`COMPOSER_DRAFT_WRITE_DEBOUNCE_MS`); on quit main sends
`ade:app-will-quit` and waits up to 500 ms (`saveWindowDraftsBeforeQuit.ts`) so
panes flush. A flush never overwrites a newer stored snapshot.

### Built-in browser internals

- **Popups** become new tabs through `setWindowOpenHandler` + `createWindow`,
  keeping `window.opener` for OAuth.
- **Permissions** are denied by default; secure-origin managed contents get a
  native Allow / Block prompt remembered per origin.
- `openPanel: true|false` on navigation and tab calls controls whether the
  Browser tool shows (`--no-panel` / `--hidden` on `daex browser`).
- Browser commands work only from a DAEX-launched chat-bound agent or owned
  terminal with a browser actor capability.
- **Inspect** produces `BuiltInBrowserContextItem` chips; hit-testing is
  `builtInBrowserHitTest.ts` (iframes via `cdpFrameTransform.ts`).
- **Login import** (`builtInBrowser/loginImport/`) seeds the shared profile with
  cookies from another browser after a domain picker. Cookies only. Reads run on
  a `VACUUM INTO` snapshot in a child process (`loginImportReadWorkerClient.ts`,
  `ELECTRON_RUN_AS_NODE=1`). Trusted-renderer IPC only; `daex browser` has no
  import command. On Windows only Firefox and Helium import (Chrome App-Bound
  Encryption). Safari needs Full Disk Access (checked via `EPERM`).
- **Link rules:** `browser.linkOpenMode` (`in-app` | `external`, in
  `local.yaml` of this computer's copy, also for a tab on another computer:
  `setLinkOpenModePin`); Mod+Click always external, Shift+Click always in DAEX
  (`resolveLinkOpenTarget`, `openLinkFromUi`). In a chat, `useChatLinkOpener`
  sends a plain click on a pull request to the PR view and on an issue to the
  issue viewer; use it for every web link in a transcript. A terminal's links
  take the same route (`useTerminalLinkOpener`), read over wrapped rows.
- **A clicked link opens in the pane's own tabs.** `openUrlInAdeBrowser` brings
  the Work Browser pane on screen and holds the link
  (`lib/pendingBrowserLinkOpens.ts`); the pane takes it when it shows, because
  only the pane knows which project's tabs it draws. After 3 s with no pane, the
  opener makes the tab in the tabs of the chat's project. A window with no pane
  (a popped-out chat, the quick prompt) uses the system browser.
- **Restored tabs never block a new one.** `restorePersistedTabs` resolves when
  the saved tabs exist, not when their pages load.
- **Per-tab capabilities** (renderer and `daex browser`, per-chat scoped):
  emulation presets (`shared/builtInBrowserEmulation.ts`), zoom (0.25–5), find,
  DevTools (excludes network logging), a 500-entry network log with auth headers
  redacted and HAR export, and recording via a hidden `getDisplayMedia` page
  (5 min cap; a login handoff aborts it).
- Work-log `localhost` URLs get chips (`withLocalhostUrls`) that open in the
  DAEX browser; **Logs** reveals the chat's terminal.

## Scenes

A **scene** is a ```` ```scene ```` fence of HTML/CSS/JS an agent wrote,
rendered live in the transcript (`SceneFrame.tsx`, `shared/chatScene*.ts`). It
is code, so it never runs in DAEX's renderer. The `daex-scene` skill teaches
agents to write one; every agent prompt carries one line on when to use it
(`buildAdeBootstrapGuidance`).

**A scene shows, and it can ask.** `ade.reply(text)` or a `data-reply`
button/form puts a draft in the prompt box after a real click (nothing is
sent). A scene is **answered** once a reader message follows it; reply
controls then go inert. A reply is never a permission. `parseSceneHostMessage`
allows only `ready`, `resize`, `settled`, `emit`, `error`, `open`, `reply`.

### The sandbox is the whole contract

- An iframe with `sandbox="allow-scripts"` and **never** `allow-same-origin`
  (that pair gives the frame back its origin).
- Documents come over `ade-scene:` (registered non-standard, opaque origin,
  served from memory by `sceneDocumentStore`; the id is a map key, never a
  path), or a blob URL fallback.
- `rendererCsp.ts` lists `ade-scene:` and `blob:` in `frame-src` only.
- `SCENE_CONTENT_SECURITY_POLICY` starts `default-src 'none'` with
  `connect-src 'none'`: a scene cannot fetch. The policy is sent as a header
  and as the first `<head>` meta; model-written CSP metas and `<base>` are
  stripped.
- It cannot stop CPU use or a misleading drawing; scenes cannot approve,
  confirm or fetch.

### The still

A scene leaves a still when it stops moving (`settled`: no animations and a
quiet DOM for 600 ms, or after 4 s). Capture is a window crop only when the
rect is provably the scene (`measureCapturableSceneRect`). Stills are filed as
artifacts with `metadata.kind = "scene_still"` and excluded from every proof
surface; one per `sceneScopeKey` (per fence), at most 32 per chat. The broker
is the index; rehydrated mounts show the still first.

### Lifetime and idle

- One IntersectionObserver per scene (`useSceneOnScreen`): mount after 120 ms
  near the viewport with no scrolling for 150 ms, unmount 4 s off screen. A
  scene that already played comes back **restored** (animations jump to their
  end).
- A settled, untouched scene idles: endless animations pause, rAF batches to
  250 ms. Measured with `scripts/perf-chat-scenes.mjs`.
- A streaming fence shows a `drawing` placeholder and mounts once when it
  closes.
- **Proof** (`window.ade.scene.attachProof`) files the current view through the
  artifact broker (or the CTO-only `computer_use_artifacts.ingestSceneSnapshot`
  in runtime-backed builds), with a lexical then realpath jail.

### The injected SDK

`window.ade` (`ade.data`, `ade.theme`, `ade.reply`, `ade.open`, `ade.ready`,
`ade.animate`, `ade.countUp`, `ade.chart`, …) ships no third-party library.
Theme values are resolved and pushed live; fonts are inlined as data URLs.

### Live data and click-through

`<!-- @scene data="lanes,sessions,prs" -->` subscribes to a read-only snapshot
from the chat's machine (`sceneData.ts`; names, counts, states and `daex://`
links, never paths or transcripts), sent on change at most once a second.
`ade.open` opens `daex://` links in DAEX and http(s) in the DAEX browser with
the chat's pin, only with focus and user activation, at most once per 800 ms.

### Previewing a scene before it is sent

`daex scene preview <file|-> [--theme] [--width]` renders in a hidden offscreen
window on the attached desktop (`scenePreviewRenderer.ts`, a partition that
refuses every request; 20 s settle, 25 s hard stop) and prints a screenshot path
(`.ade/cache/scene-previews/`, newest 20) plus problems from `lintSceneSource`.

### Limits and failure

Source ≤ 96,000 bytes (`SCENE_LIMITS.maxSourceBytes`); height 120–960 px; 64
documents in the store. Errors pin to the toolbar without tearing the frame
down; a throw before `ready` collapses to a banner with Retry / Show code.

## Generated media

Images, videos and 3D models an agent makes show as one card in the thread
(`GeneratedMediaCard.tsx`), whatever the provider. The event drives it:
`generated_media` (`shared/generatedMedia.ts`: `mediaKind` image, video or
model; `paths` on the chat's machine; `posterPath`; `jobId` for a background
job) or the older Codex-shape `codex_image_generation`. A later event with the
same `itemId` updates the card in place, wherever it is in the thread
(`chatTranscriptRows.ts`), so a job that finishes turns later settles the card
it started. `PROVIDER_MEDIA[…].generated` records each provider's source:

- **native:** Codex (`imageGeneration` item), Cursor (`generate_image`), Droid
  (image blocks), OpenCode 2.4 (`generate_image` / `generate_video` jobs: the
  call's `metadata.jobID` starts a running card, the job's `session.synthetic`
  notice settles it with the saved paths, also after a server restart;
  `openCodeMediaJobStarted` / `openCodeMediaJobSettled`).
- **daex** (`generatedMediaWatcher.ts`): every other provider. A finished call
  of a media-making tool (`mediaGenerationToolKind`: `generate_image`,
  `image_generation`, `generate_video`, `image_to_3d`, …) whose result names
  absolute media paths becomes a card; a 3D tool's image is its poster. Muse's
  `image_generation` and its 3D tool (GLB, FBX, USDZ) come through here; the
  3D tool's name was not captured, so this is `partial`.

**Reading the files.** A thumbnail or poster is read on the chat's machine by
its pin (`readAttachmentImageDataUrl`, the chat image reader: project, lanes,
temp, Downloads, Documents, Desktop). A click opens the file in the Files
viewer (`ChatAttachmentPreviewModal` → `ViewerHost`) through the pinned Files
API when the file is in a workspace. A file outside every workspace (OpenCode
saves to its temp folder by default) opens as a loose folder of this disk
(`files.openExternalPath`) only when the chat runs on this computer
(`chatRunsOnThisComputer`); a chat on another machine shows the read
picture, or says the file is outside its workspaces. Never a local path for
another machine's file. The phone does not show the card yet.

**3D viewer** (`files/v2/viewers/Model3dViewer.tsx`, `model3dScene.ts`):
viewer kind `model3d` for GLB, glTF, FBX, USDZ/USD/USDA/USDC, OBJ and STL,
with three.js's own loaders. ViewerHost loads it with `retryableLoad` (a
failed load can be tried again), and each loader is a further dynamic import, so three.js reaches the window only when a
3D file opens. Bytes come through the pinned Files API; a `.gltf`'s buffers
and textures are read ahead the same way, because the renderer CSP allows no
`fetch` of `blob:`/`data:` (textures load as `<img>`). It draws only on a drag,
a resize or while an animation plays. Draco and meshopt compressed models need
a WebAssembly decoder the window does not load: the viewer says so and offers
**Open in system viewer**.

## MCP Apps

An **MCP App** is a page an MCP server ships with a tool (`_meta.ui.resourceUri`
`ui://…`); DAEX shows it under the tool call. The page is third-party code.
Runs in Claude, Codex and Copilot chats on desktop and iPhone; other providers
show ordinary rows; hosted web shows fallback text. `PROVIDER_MEDIA[…].mcpApps`
(`shared/providerCapabilities.ts`) records each provider's answer.

- **Copilot** (SDK 2.0.7, experimental): the worker opens interactive sessions
  with `mcp.enableApps`; the runtime keeps it only behind its `MCP_APPS` flag
  (or `COPILOT_MCP_APPS=true`) and says so in `capabilities.ui.mcpApps`, which
  the runtime keeps as `CopilotRuntime.mcpApps`. The tool call names its page
  (`tool.execution_start` `toolDescription._meta.ui.resourceUri`, mapped onto
  `mcp.resourceUri` like Codex). Reads, calls and the tool list go through the
  worker's `mcp_apps` request to `session.rpc.mcp.apps` (`readResource`,
  `callTool` with the app's own server as `originServerName`, `listTools` per
  connected server).
- **Qwen: not supported.** Qwen 0.28.7 renders apps only when the client sends
  `clientCapabilities._meta["qwen.mcpAppHost"]`, but ACP has no method to read
  a `ui://` page and `qwen/session/mcp-app/call` needs the private parent
  secret Qwen's own serve bridge holds. DAEX does not send the flag.
- **Capture** (`mcpAppHost.ts`): on tool completion, read the page through the
  chat's provider session (`query.readMcpResource` for Claude, needs
  `mcp_read_resource_v1`; `mcpServer/resource/read` for Codex;
  `session.rpc.mcp.apps.readResource` for Copilot), require
  `text/html;profile=mcp-app` ≤ 4 MB, store it (`mcpAppStore.ts`) and emit an
  `ade_card` `mcp_app` (`mcp-app:<tool call id>`). Claude Code is told it may
  render apps via `CLAUDE_CODE_MCP_APPS_HOST=1` (undocumented; recheck on CLI
  bumps).
- **Sandbox:** same as scenes, served from `mcpAppDocumentStore`
  (`ade-scene://app/<id>`) with a policy built in main by
  `buildMcpAppContentSecurityPolicy` from the resource's declared origins only
  (https/wss hosts; no `'self'`, nested frames, eval, workers or device access;
  ≤ 128 origins).
- **Frame messages** (`McpAppFrame.tsx`, `parseMcpAppFrameMessage`):
  `ui/initialize`, tool input/result notifications, size changes, `ui/open-link`
  and `ui/message` (only right after a click), `tools/call` and
  `resources/read` (to the brain). Everything else is refused.
- **Calls back** (`chat.mcpAppRequest`): only while the chat's Claude query,
  Codex app-server or Copilot session is live (nothing is woken); read-only tools run at once;
  others need `userActivated` and, the first time, a user-only approval card
  (Allow once / Always allow / Don't allow). Grants are per server and tool,
  stored in `agent-chat:mcp-app-grants:v1` (`mcpAppGrants.ts`) with a server
  definition fingerprint when readable. `chat.mcpAppRequest` and
  `chat.revokeMcpAppGrant` are in `ADE_ACTION_USER_ONLY`.
- **iPhone** (`WorkMcpAppView.swift`): `chat.getMcpApp` and
  `chat.mcpAppRequest` sync commands; pages ≤ 1 MB; the policy comes from the
  Mac and the phone refuses pages without it; the page runs in a sandboxed
  iframe inside a DAEX shell page.
- **Limits:** 4 MB page, 512 KB stored input/result, 40 apps per chat. A page
  that does not handshake in 10 s folds to a banner; **Reload preview** never
  re-runs the tool.

## Claude mod UI

A Claude Code **mod** is a plugin with a hooks module that can draw a status
line, toasts, a band above the prompt and panes. DAEX chat draws them in one
dock on the composer; **off by default** (`ai.chat.claudePluginUiEnabled`,
Settings › Chat › Claude mods).

- **The channel is private:** `ui_status`, `ui_toast`, `ui_panes`,
  `ui_invalidate` system messages from the CLI; `ui_render`, `ui_press`,
  `ui_input`, `ui_select`, `ui_close` control requests via the untyped
  `Query.request`. None is in the SDK types. **A failure here never touches a
  turn**: `claudePluginUiService` checks `request` exists, times out each call
  at 5 s, swallows errors.
- Both Claude loops pass messages to `claudePluginUi.ingest` first; mod
  messages never count as model activity or hold a turn open.
- Trees pass `sanitizeClaudePluginUiTree` (known elements only, bounded,
  control/bidi characters stripped); links follow
  `safeClaudePluginUiHref` (https or localhost http) and open in the system
  browser.
- Snapshots go out as transient `session_meta_updated` (`claudePluginUi`),
  never to transcript, database, phones or web
  (`isClaudePluginUiOnlyMetaEvent`). Desktop reads `chat.getClaudePluginUi` and
  acts with `chat.actOnClaudePluginUi` on the chat's machine
  (`callPinnedOrBoundRuntimeActionOr`).
- A press is bound to the process `generation` that drew it and is never
  resent. Both actions are user-client only (`CLAUDE_PLUGIN_UI_ACTION_NAMES`).
- Not drawn on hosted web or iOS; a tracked CLI draws its own.

## Pi UI bridge, `ask_user`, and extensions

Pi asks the human from `AuthInteraction` (login), custom tool `execute`, and an
extension's UI context. `piSdkUiBridge` funnels all three into one reverse-RPC
channel (protocol version 2): `ui_request`, `ui_response`, `ui_notice`,
`ui_cancel`, each with an `origin` (`auth`, `tool`, `extension`, `approval`).

- `bridge.request()` never rejects; dismissals, aborts and timeouts resolve
  `null`.
- Every desktop path answers exactly once, including interrupt and teardown via
  `cancelPendingInputsFrom(managed, "pi", "ade")`. That helper must get every
  source the ending turn owns, or the session stays blocked (OpenCode drains
  `"opencode", "ade"`; Codex `"codex", "ade"`).
- Requests become pending inputs with `source: "pi"`.

**`ask_user`** is injected into every Pi chat (personal chats too); declining
tells the model to continue and state its assumption. **Approval gating** of
`bash`/`edit`/`write` and MCP tools: see [tool system](tool-system.md#pi-tools)
and [agent routing › Pi](agent-routing.md#pi).

**Extensions** load by default (`ai.chat.piExtensionsEnabled`) on DAEX's
`ExtensionUIContext` (`select`/`confirm`/`input`/`editor` → cards;
`notify`/`setStatus` → notices; TUI-only surfaces do nothing). A `confirm` is
an approval card (the request sets `approval: true`) unless the extension
passes a `blockedKind` other than `"permission"`, Pi's default for `confirm`
since 1.6.1; "allow for this chat" on it allows that one call. Boundaries:

- **Repository code never loads:** `SettingsManager` with `projectTrusted:
  false`, so only `~/.pi/agent/extensions` loads, never a checkout's `.pi/`.
- Only in modes that grant tools outright (`edit`, `full-auto`); not in
  read-only or ask-first modes, nor personal chats.
- **Extension tools run outside DAEX's permission modes**; a one-time notice
  says so.

## External chat import

The external-session import turns a CLI session of any provider in
`EXTERNAL_SESSION_PROVIDERS` into a DAEX chat
(`externalSessionsService.importExternalSession` → policy in
`shared/externalSessionPolicy.ts` → `agentChatService.importExternalChatSession`,
which stamps `importedFrom` and returns the summary). Full doc:
[External Session Import](../terminals-and-sessions/external-session-import.md).

| Path | When | How |
|---|---|---|
| Claude native | Claude-family target or none | Reads the source JSONL; a copy or another cwd writes a copied transcript with a new id and resumes it. |
| Codex native | Codex-family target or none | `thread/read`; a fork calls `thread/fork` first. |
| Native continue | Droid, OpenCode, Pi, Copilot (`mode: "resume"`) | Seeds the provider's session pointer so the first turn opens the CLI's own session (session folder must be the lane root). |
| Replay copy | Everything else | History from `loadExternalSessionEvents` is staged as a transcript replay. |

Chat continue is not offered for Cursor or the ACP providers. Seeding reads the
last 32 MB (`MAX_IMPORT_TRANSCRIPT_BYTES`) and keeps the newest 2,000 content
events (`externalChatHistoryImport.ts`); imported tool turns get a `done`
(`withImportedTurnBoundaries`).

## Recently deleted chats

Deleting a chat never touches the agent's own copy. Settings › Deleted &
Archived › Recently deleted (`daex chat deleted list|reopen`) reads those
copies back (`deletedChats.ts`; `deletedChatLocator.ts` finds them, and a chat
whose copy is gone leaves the list).

- A row is written just before the delete; `deleted_chats` stays on this machine
  (excluded from CRR sync). The delete returns `{ recoverable }`.
- **DAEX keeps its own copy too** (`deletedChatFiles.ts`). The agent's copy
  holds the messages only; DAEX's record and transcript hold the tool cards,
  compaction dividers, notices and turn stats. A delete the person can undo
  moves both to `.ade/cache/deleted-chats/<id>/`, and a reopen puts the
  transcript back. They go when the chat leaves the list or after 30 days
  (`DELETED_CHAT_FILES_KEEP_DAYS`, the same window as a deleted lane;
  `pruneKeptChatFiles` runs from the lane lifecycle scan).
- Copilot and OpenCode keep connection IDs and key revisions in the deleted
  row's `cli_json`. Reopen checks the retained chat record first and falls
  back to the row if needed. When neither identifies the original connection,
  Copilot leaves the chat in Recently deleted. OpenCode can show the history
  but requires a new choice before a paid send. Free and local models remain
  available. An older row can lose its only record after the 30-day window.
- **Reopen** goes through the external-session import (same lane continues;
  another lane is a copy). **Remove from list** is user-only
  (`chat.removeDeletedChats`).
- A lane delete records its chats first; restoring the lane reopens them.
- `RecentlyDeletedSection.tsx` lists every online machine; each row's calls
  carry its machine pin. Hosted web uses `chat.listDeleted`,
  `chat.getDeletedDetail`, `chat.reopenDeleted`, `chat.removeDeleted`.

### Agent CLI sessions

A tracked agent CLI terminal (`row.tracked && isTrackedAgentCliToolType(row.toolType)`)
follows a chat's lifecycle through the same `chat.*` actions, on its owning
machine (`cliSessionLifecycle.ts`).

- **Delete** stops the CLI, waits up to 3 s for its conversation id, writes a
  `deleted_chats` row with `kind = 'cli'`, then removes the row. **Reopen**
  resumes it (`ptyService.resumeSession`) when the agent still has the
  conversation, else starts a fresh CLI with the old launch settings.
- **Archive** stops it at its prompt (a mid-turn CLI finishes first) and cancels
  its scheduled work.
- **Handoff and fork** start a new chat (fork via the import when the
  conversation id is known; otherwise a deterministic brief).
- **Moving to another machine** (`cliCrossMachineMove.ts`) packs Claude Code's or
  Codex's conversation file, writes it under the destination lane path, and
  resumes there; other agents start fresh with a brief. Refused mid-turn (use
  `--when-turn-ends`). The source row is locked to the destination
  (`setMovedAwayCliLock`). Agents may move only CLIs their own chat started.
  The destination must answer `cliMoveSupport: 1`.

#### Continuing a chat in a CLI

Starting a Claude Code or Codex CLI from a chat (**Chat to CLI**, `ChatToCliDialog.tsx`)
has four ways. The source chat is never changed; the CLI is a new chat.

- **Fork** and **Resume** are native: the provider's own saved session, on the chat's
  own account. Same provider only. A chat that ran on a preset or an API key, or whose
  original session or account is gone, carries its messages over as text instead.
- **Chat history** (`transcriptChat`) is the way for a chat from another provider, and
  the default when native is blocked. The chat's computer puts its latest messages (up
  to 12, within 8,000 characters) in front of the first message the person writes.
- **Brief** starts from a short prompt the person can edit in full, from any source
  provider.
- On DAEX Cloud, the subscription rule in [DAEX Cloud](../ade-cloud/README.md) applies
  to the CLI as well.

#### Talking to an agent CLI session

`chat.messageSession`, `steer`, `interrupt`, `restartSession`, `updateSession`,
`switchAccount`, `regenerateSessionMetadata`, `listPendingInputs`,
`respondToInput` and `approveToolUse` also take a tracked CLI session id
(`agentCliSessionActions.ts`), running on the terminal's machine. Plain shells
are refused with a pointer to `daex terminal write`.

The Desktop and Web prompt box, `daex chat send --attach <path>`
(`chat.messageSession`) and `chat.steer` share the same attachment handling.
Relative paths resolve in the CLI's lane on its machine. The composer uploads
local files and pasted images to that machine first. The host copies files
from the project into the lane's attachment store when needed and appends
quoted `@path` references to the prompt. Desktop and Web keep file references
with each queued message, including when the message moves to the continuation
draft after the CLI exits. The host stages them when the user resumes. On iOS
both Queue and Steer send the uploaded file references to the same host.

The prompt box offers Queue for providers with free-prompt detection. Other
providers take the line immediately. A blocking DAEX card holds queued typing
on the host even when the box is hidden. Non-blocking cards leave typing live.

| Command | On a tracked agent CLI |
| --- | --- |
| `send` | Typed at a free prompt (`deliverWakeToSession`); busy → a durable queued wait (`delivery: "queued"`, cancel with `daex chat wait --cancel`). |
| `steer` | Types mid-turn. A sign-in hold, terminal question or blocking DAEX card must be cleared first. |
| `notify` | Arms a webhook on the machine that runs the session. A local miss triggers the same account lookup as `status`. |
| `interrupt` | Presses the CLI's own stop key (`pty/agentCliKeys.ts`): Esc; Esc twice for OpenCode and Devin; Ctrl-C for Cursor, Copilot and Grok. Nothing at a free prompt. |
| `restart` | Stops, waits up to 5 s, resumes in the same row. |
| `update` | Title and pin stay on the row. Model, effort, fast and permission changes require an idle CLI that can resume with those settings. DAEX rejects known models from another provider before stopping the process. Native IDs can be newer than the catalog, and custom routes choose their own models. |
| `switch-account` | Claude and Codex: copies the conversation into the new account's config home and relaunches. |
| `pending` / `respond` | One `cli-prompt` item while the CLI waits at its own prompt; `--approve` / `--approve-session` / `--deny` press the provider's keys (Claude Code, Codex, Cursor only). |

## New-lane launches

A chat on **Auto-create lane** is launched by the brain
(`chatLaunchService.ts`). The client picks `launchId` (the session id) and the
lane id, calls `chat.startLaunch` and opens the chat at once; the brain publishes
a full `ChatLaunchSnapshot` after every change. A **configured** new lane (the
picker's `+`) passes a recipe in `ChatLaunchArgs.laneConfig` (`root` / `child` /
`import`); nothing is created until Send.

Stages:

1. **Fetch base branch** (omitted when lanes come from the local base): only
   that branch (`chatLaunchStartFetch.ts`); the commit it read is the one the
   lane starts from. See [Lanes](../lanes/README.md#reserved-ids-checkout-progress-cancellation).
2. **Check out files:** `laneService.create` with the reserved id, streaming
   git's progress. Retries clean leftovers (`cleanupReservedWorktree`) and adopt
   an existing lane row (`findLaneIdentity`).
3. **Apply lane template / set up environment** (`runLaneEnvironmentSetup`),
   only when configured. A chat or CLI launch runs it with `background:
   "detach"`: once the template's blocking steps ran, the agent starts the way
   Start now does while background steps keep running (the stage stays
   running; a background failure ends it as a warning). The opening message
   carries a hidden `<daex-lane-setup>` block, a CLI terminal gets
   `DAEX_LANE_SETUP=running`, and a background failure after the agent started
   sends one notice into the chat. A restart while background steps run keeps
   the launch completed with the environment stage as a warning, so Retry never
   reruns setup under the agent's edits. See
   [Lanes › Background steps](../lanes/runtime.md#background-steps-and-detach).
4. **Start agent:** `createSession` with `sessionId = launchId`, the opening
   message, then messages queued during setup (`chat.queueLaunchMessage`; a
   failed delivery stays listed and retries). A CLI launch stops at
   `awaiting-client`; the client reports with `chat.completeLaunchClient`.

Attached issues (Linear, GitHub, Jira: `contextAttachments`) show on the
opening message for the whole setup (`snapshot.prompt.contextAttachments`,
checked by the parser, since every client renders them) and travel with each
queued message. A current host marks every launch snapshot
`keepsIssueContext`; an older one drops a queued message's issues, so without
the mark the composer puts them back in the box (or in that chat's saved draft)
with a note. The iPhone shows no issue chips on user messages.

The lane gets a deterministic name, then `generateAutoLaneIdentity` renames it.

- `chat.cancelLaunch` is for setup only (after the agent starts it refuses);
  it deletes everything the launch created, including the branch.
- `chat.retryLaunch` reruns from the first unfinished stage without
  duplicating anything. `chat.startLaunchNow` starts the agent during
  environment setup ("Start anyway" after a failure).
- Snapshots stream as `chat_launch_event` (desktop, web, phone);
  `chat.listLaunches` hydrates. Once the chat exists the brain writes an
  `ade_card` `lane_setup` (`buildLaneSetupCard`, `lane-setup:<launchId>`).
- Records persist under `.ade/cache/chat-launches/`; a brain restart turns a
  running launch into `failed` with Retry.

#### A computer without the project

A pick in **Run on** only selects the computer: nothing opens and nothing is
copied. Send opens `CopyDestinationDialog`, which shows the folder
(`useDraftMachineSetup`, `projects.planCopy`): "Copies to <path>" or "Uses
<path>", and **Change**. When that computer has several folders of the project,
the person picks one there. **Cancel** keeps the draft.

- **Copy and send** (or **Use folder and send**) opens the chat at once. The
  window runs the copy as the first step of
  `LaneSetupCard` (`ChatLaunchLocalRecord.copyFirst`, stage `clone`). Then it
  sends `chatLaunch.start` to that computer with the finished step in
  `priorStages`.
- The launch stays listed in the tab it started in. `chatLaunchHostKey` names
  the computer that hosts it.
- **Cancel** stops the copy. **Retry** asks for a new plan and copies again.
- The copy needs this window: if it closes before the hand-off, the launch ends.

### DAEX Cloud lanes

<a id="ade-cloud-lanes"></a>

A launch with `cloud: { sizeId, shapeId? }` (`shared/cloudTiers.ts`) gets one new DAEX
Cloud computer for its one lane, made by the account server's launcher
(`/cloud/launches`; see [DAEX Cloud](../ade-cloud/README.md)). The owner (desktop
main `cloudLaneLaunchService.ts`, or a brain for the CLI) sends the launch
(`foundCloudLaunches.ts` shows the ones other devices sent); the
computer joins the account, clones the repo and starts the same launch on its
brain (same `launchId` and `laneId`).

- Three rows precede the brain's (`cloudLaneComputerStages.ts`): **Make
  computer**, **Join your account** (with **Approve** when it cannot sign
  itself in), **Clone repository**.
- After hand-off the brain finishes with the desktop closed. A repeated start
  returns the same launch and computer (server `replayRequest`).
- Retry replaces a computer that failed before its agent started, under the
  same id. Cancel before hand-off asks the server first.
- Records in `<userData>/cloud-lane-launches/`. Only GitHub origins, no
  uncommitted start, ≤ 10 files of 25 MB on the first message.
- Kinds: `chat`, `cli` (parks at `awaiting-client`), `lane`
  (`daex lanes create --machine cloud`).

#### Run on DAEX Cloud in the composer

<a id="run-on-ade-cloud-in-the-composer"></a>

- **Run on:** `DraftMachinePicker` always lists one **DAEX Cloud** row for a
  signed-in account (`renderer/state/cloudAccess.ts`); lane computers get no
  rows.
- **Lane:** Auto-create, then this project's DAEX Cloud lanes from computer
  metadata (nothing wakes). DAEX Cloud has no main checkout.
- **Size** (new lane only): tiers from the account catalog; the default is the
  account preference `cloudDefaultTier`, saved when the size popover closes.
- Send: a new lane calls `chatLaunch.start` with `cloud`; an existing DAEX Cloud
  lane sends through its computer's pin (`adeCloudLaneBinding.ts`), waking it.
- **Before Send**, a label holds Send off (text stays) when DAEX Cloud cannot take
  the message (account facts from `CloudAccountState`; start problems from
  `cloudLaneLaunchStartRefusal` in `shared/cloudLaneLaunch.ts`, which main also
  uses). A DAEX Cloud draft shows no local sign-in strip.

### Messages to an asleep or deleted DAEX Cloud chat

<a id="messages-to-an-asleep-or-deleted-ade-cloud-chat"></a>

A send never waits for a DAEX Cloud computer to start: the account server queues
it (`POST /cloud/chats/:machineKey/:chatId/messages`), and the computer takes it
when up.

- **Asleep computer:** `cloudSavedChats.ts` sends through the queue
  (`sendThroughAdeCloudQueue`); the queue id is the send's `clientSendId`.
  Settings picked since the last send ride the queued message (`settings`) and
  are applied by the computer before sending.
- **Deleted computer:** the queue starts a launch that continues the chat on a
  new computer in the same chat row (native capsule for Claude, Codex,
  OpenCode; transcript replay otherwise). Files wait.
- Without queue support an asleep computer is woken; a deleted computer's chat
  shows `SAVED_CHAT_COMPUTER_GONE_MESSAGE`.
- The chat shows queued messages as the person's own bubbles with Cancel
  (`useCloudQueuedBubbles.ts`); delivery is matched by `clientSendId`; failed
  ones offer **Put back** / **Dismiss**. `CloudQueueSendCard.tsx` shows a new
  computer's setup. Reads happen on open and focus, no timer.

### Launch defaults follow the account

A new draft starts from the newer (`updatedAt`) of the machine's launch defaults
(`chat.launchDefaults`, pinned, `chatLaunchDefaults.ts`) and the account row
`chat.launchDefaults.v1` (scope `all`), merged in `accountLaunchDefaults.ts`.
Fast mode never goes to the account. A saved per-pane draft with a model wins
over both.

## Session lifecycle

1. **Create:** `createSession` (`ade.agentChat.create`) persists an
   `AgentChatSession` and emits `status: "started"`.
2. **Warm up** in the background (Claude: 20 s watchdog around `startup()`).
3. **Send:** `sendMessage` (`ade.agentChat.send`, action `chat.sendMessage`).
   `chat.messageSession({ sessionId, text, kind })` is the agent-to-agent
   primitive: `auto` (steer an active session with the provider's default mode,
   wake an idle one; Cursor Cloud routes to `interrupt`), `queue`, `wake`,
   `interrupt-replace`. CLI: `daex chat send` (auto), `daex chat message --kind`,
   `daex chat status` (`chat.getTurnStatus`: RUNNING / BLOCKED / WAITING /
   IDLE), `daex chat read` (bounded `chat.readTranscript` / `readTranscriptPage`).
   - **Scope:** a session-bound agent's scoped calls apply only to its own chat;
     `chat.messageSession` is the way to reach another. A cross-session target
     fails with `policyDenied` / `session_scope_denied`. A kickoff
     `chat.sendMessage` to the caller's own empty direct child is converted.
   - **Timeouts:** interactive sends have no clock. `runSessionTurn`
     (automations, headless) defaults to 5 min (`null`/`0` = none), with an
     optional `idleTimeoutMs` that pauses while tools or approvals are open
     (`sessionTurnLimits.ts`). Expiry interrupts the turn, never the chat.
4. **Stream** to the renderer via `ade.agentChat.event`. Codex turns run a
   no-first-output watchdog that reconciles with `thread/read`, tries one
   restart + resume, then publishes `turn_health`.
5. **Complete:** terminal `status`, optional `turn_diff_summary`, text flush,
   idle, next queued steer. A terminal failure also stops active child
   subagents.
6. **Dispose** ends the runtime and persists `disposed`. Project close and quit
   end chats `completed` or `detached` and keep durable schedules. Lane
   archive/delete disposes every session of the lane.

### Settling

Settling writes `settledAt`; it stops nothing (`sessions/settleWiring.ts` only
refuses a running turn). In `Needs you`, settle uses one transaction with
`dismissPendingInput: true` (`dismissPendingInputForSettlement`), never
`respondToInput`. Tracked CLIs can dismiss only an explicit `daex chat ask`
marker.

### Parallel launch

Renderer-orchestrated: one lane per model slot from the current branch
(`<base>-<model-family>`), progress persisted under
`agent-chat-parallel-launch:<projectRoot>:<parentLaneId>` in `kv`, one session
per lane with the same prompt, then `/lanes?laneIds=…&inspectorTab=work`.
Unfinished state is recovered and cleaned on reload.

### Runtime eviction and budget

- **Inactivity eviction** every 15 s (`SESSION_CLEANUP_INTERVAL_MS`): an idle
  runtime with no pending input is torn down after 3 min
  (`SESSION_INACTIVITY_TIMEOUT_MS`, all providers). Restarts are cheap (prompt
  cache).
- **Background-work exemption** for Claude and OpenCode runtimes, up to 3 h of
  silence (`RUNTIME_WORKLOAD_EXEMPTION_MAX_SILENCE_MS`); then reclaimed with a
  notice (`agent_chat.runtime_workload_exemption_expired`).
- **Teardown reasons:** terminal (`handle_close`, `ended_session`,
  `model_switch`) invalidate provider pointers; non-terminal (`idle_ttl`,
  `budget_eviction`, `pool_compaction`, `paused_run`, `project_close`,
  `shutdown`) persist state so the next turn resumes the same provider session.
  A `model_switch` that stays on the same provider, account and route passes
  `keepProviderThread` and keeps the pointer like a non-terminal reason (see
  [Switching models and providers](#switching-models-and-providers)).
- **Unattended release:** with no client connected, the brain releases quiet
  chats after 30 s (`releaseUnattendedRuntimes`, `brainIdleMemory.ts`), keeping
  live turns, pending sends, pending input and claimed background work. On a
  DAEX Cloud computer, every idle release waits two minutes after a wake
  (`holdIdleReleaseAfterWake`, fed by the brain's wake monitor and the
  keep-awake's `onWakeSign`): the
  links that close then died in the sleep, and the message that woke the
  computer needs its agent.
- **Cursor resume** may return a new agent id; `stageCursorSdkAgentRotationRecovery`
  stages a continuity block.
- **Close guards:** `hasActiveWorkloads()` guards close and quit;
  `hasRetainableSessions()` keeps projects with idle chats warm; a throwing probe
  keeps the project open.
- **The runtime budget** `MAX_CONCURRENT_ACTIVE_RUNTIMES` (5,
  `chatRuntimeBudget.ts`) is per process (desktop main and brain each build one)
  and evicts the globally least-recently-used releasable runtime. Never go back
  to a per-project cap. With nothing releasable it yields rather than kill a live
  turn.

### A Cursor worker that died mid-run

A worker that dies mid-run leaves the run marked active in the SDK's local
store, so later sends are refused (`Agent <id> already has active run`).
`sendExpiringDeadRun` (`cursorSdkWorker.ts`) expires it with `local.force` and
re-sends, keeping the agent and history.

A Stop that arrives while a run is still starting is never lost. Stopped while
DAEX builds the prompt, nothing is sent and the turn settles as interrupted;
stopped while the worker prepares images, reopens the agent or the SDK loads
plugins (which can take minutes), the send does not start or the run is
cancelled the moment it exists.

### Resuming an interrupted Cursor turn

`chat.recoverTurn` with `resume_turn` continues a local Cursor turn that ended
stopped, failed, or with its worker gone, from its last saved step
(`agent.resumeTurn()`, @cursor/sdk 1.5.4+). It works from a fresh worker after a
crash: the SDK only needs the old process to be gone.

- The chat service records one resumable turn per chat (`cursorResumableTurn`,
  persisted) as soon as Cursor starts its run, so a brain that dies mid-turn
  leaves it resumable after a restart. The turn's end keeps it (stopped,
  failed, worker gone) or drops it (completed). Any later turn, or a rotation
  to a new agent, supersedes it. Auth and usage-limit failures do not offer it;
  their own cards are the next step.
- A resume is a new turn, so it passes the same gates as a rerun (spend cap,
  disk pressure); a refusal leaves the turn resumable.
- The resume is a new turn with no user message; its `status: started` carries
  `resumedFromTurnId`. The worker passes the same inline MCP servers as a send,
  and shows nothing until Cursor starts the run.
- When Cursor refuses (`resume_nothing_saved`, `resume_not_interrupted`,
  `resume_options_missing`, `resume_missing_last_run`, `agent_busy`), DAEX
  re-asks the last request (`interrupted_turn_recovery`). A Stop before the
  resume starts cancels it without the fallback.
- Progress is `turn_recovery` with `action: "resume_turn"`; the answer's
  `resume` is `continued` (with the new turn id) or `re_asked` (with the
  refusal).
- Clients learn a turn can be resumed from `turn_resumable` (offered once the
  turn is over; withdrawn with empty `supportedActions` when a later turn
  starts or the record goes), and draw Resume on the shared turn-health card.
  See [agent-cards.md](agent-cards.md#turn-health).

### Cursor thread recycling and the first-event watchdog

A Cursor transport failure (stream reset, `ECANCELED`/`EPIPE`) poisons the
server-side agent thread while the worker lives; later sends hang silently.

- The shared quiet watchdog posts "Cursor hasn't answered" after 90 s
  (`CURSOR_SDK_FIRST_EVENT_WATCHDOG_MS`); it is advisory.
- A transport error before any event, or **Restart Cursor**, runs
  `recycleCursorSdkAgentThread`: cancel (≤ 3 s), force-evict the worker, arm a
  forced rotation to a fresh agent seeded with the transcript.
- At most one automatic re-send per user turn (`runCursorSdkTurnWithRecovery`,
  `forceExpireActiveRun`), reported once.
- **Expired access tokens** (`isCursorSdkStaleAccessTokenText`) recycle with
  `preserveAgentId: true`: a new worker resumes the same agent. A second failure
  says to sign in again.
- Queued steers survive the swap or are cancelled with a notice. The intents
  (`cursorSdkForceExpireNextSend`, `cursorSdkPendingRotationPreviousAgentId`)
  persist across restarts.

### Cursor worker orphan guard

Workers guard themselves when their brain dies without unwinding
(`cursorSdkWorkerGuards.ts`: stop sending once disconnected, ignore EPIPE,
2 s exit deadlines, poll the owner pid from `--ade-owner-pid=<pid>`).
`recoverCursorSdkWorkerOrphans` runs at brain and desktop startup and kills only
workers whose owner pid is dead (shared helpers in
`services/shared/processOrphans.ts`).

### Message delivery, turn health, and quiet diagnostics

Codex steers carry the same client ID through a direct send or a hold during
automatic compaction. DAEX matches a `userMessage` receipt to that ID in the
same turn. Only live items without an ID can match by unique input text,
including attachment labels. A provider item can acknowledge only one
message across its start and completion. When the turn ends before the
request returns, a `submitted` row anchors the bubble without claiming
acceptance. A late receipt updates that bubble. Recent Codex steer send
IDs remain protected against client retries across interruptions and restarts.

An interrupted accepted steer offers **Run next**, **Edit** and **Dismiss**
(`chat.resolveUnprocessedMessage`, durable `user_message_resolution`).
On reconnect and before replay, DAEX checks the five most recent turns.
**Run next** requires the original interrupted turn with a full item list
and no matching or ambiguous receipt. DAEX checks for a late receipt
again immediately before dispatch. If verification fails, or a normal
turn ends without a receipt, desktop shows **Read status unknown** with
**Edit** and **Dismiss**. A missing receipt never triggers a retry.

`user_message_reaction` (CTO emoji on a user message) and
`assistant_message_reaction` (person's emoji on a CTO reply) are keyed by
`userMessageReactionKey()` / `assistantMessageReactionKey()`.

- **Turn health:** stalls use provider-neutral `turn_health` and
  `chat.recoverTurn` (`wait`, `nudge`, `retry_same_runtime`, `restart_resume`;
  `resume_turn` continues an interrupted Cursor turn, see above);
  progress is recorded as `turn_recovery`, `recovering` first for every
  provider. One card draws all of it; see
  [agent-cards.md](agent-cards.md#turn-health).
- **The shared quiet watchdog** (`chatQuietWatchdog.ts`) covers every provider:
  2 min to first event, 6 min mid-turn (Cursor first event 90 s, Antigravity
  6 min). Agents drop a silent model stream after 5 min and retry by themselves
  within seconds, so 6 min lets that retry answer before a card goes up.
  Explainable silences (pending approval, open tool, a helper at work: a
  subagent of any turn, a chat this one started, or one only Antigravity's own
  log shows) are watched again; anything else posts
  one "<Provider> hasn't answered" card with **Restart** / **Keep waiting**.
  A helper that parks does not clear the card; one that ends does, and the
  card then says that background work ended.
  With a record of the provider's own retry (`turn_health.providerRetry`) the
  card says so instead. After Keep waiting, the next card counts the whole
  silence. It
  never restarts or re-sends by itself; restart is the user's, sent with the
  chat's pin. Before a Codex card, DAEX reads the turn back
  (`thread/turns/list`); an item the live stream already showed in the same
  state is not progress and is not shown again. An answer counts as shown only
  when its text arrived live, so lost text is restored. An async question has
  no text; its live card counts as shown, so a dismissed card stays dismissed.
  An unclicked card becomes a receipt when the agent answers again or the
  turn ends; a deadline the machine slept through restarts the wait. It is
  the chat's only quiet warning.

### When the host machine sleeps

On an announced suspend, every session with a turn in flight gets a
**Paused — computer asleep** chip, replaced on wake with **Resumed · paused 4m**
(`hostSleepChipTracker.ts`, keyed `host-sleep:<sleepId>`).
`shouldAttributeRetryToHostSuspend` holds (does not consume) a transport retry
that a sleep explains: no HTTP status, a transport-class cause, and either a
fresh `asleep` announcement or within 30 s of an announced resume
(`HOST_RESUME_RETRY_GRACE_MS`). Logged as
`agent_chat.api_retry_held_for_host_suspend`. Keeping the machine awake is
opt-in ([onboarding and settings](../onboarding-and-settings/README.md#keeping-the-machine-awake)).

Codex moderation metadata is kept but not drawn; it folds into the turn's
`turn_diagnostics` ("Turn details").

## Side chats (`/side`)

A side chat is a read-only native fork of a Work chat for a side question.
`/side <question>` (desktop, web, iOS), the **Side chat** row pinned above the
chat actions drawer's footer (desktop, web; iOS: ⋯ → Side chat), or
`daex chat side <session> "<question>"` opens it (`startSideChat`,
`sideChatService.ts`) on the main chat's machine, in the same lane, provider
and account. It starts on the main chat's model; its own composer's picker
offers any model of that provider (`modelId`; `updateSession` refuses another
provider). Its model is fixed when it answers through the main chat's session
(Copilot opened mid-turn, `sideChatAsksMain`) or runs on a Custom provider
(`presetId`), which picks the model.

- Linked by `sideChatParentSessionId` / `sideChatSessionId`; not a spawned
  child (never reports or nests). One per chat.
- Only providers that fork natively (`SIDE_CHAT_PROVIDERS` in
  `shared/sideChat.ts`: handoff-fork providers minus transcript-replay ones).
  Mid-turn forks cut at the last finished turn where the provider can
  (`claudeSideChatCut`, Codex `beforeTurnId`, Muse `session/sideChat`, Pi
  `piForkCut`).
- No history is copied into its transcript; the side-chat role rides the first
  message (`buildSideChatFirstPrompt`) to keep the prompt cache.
- **Read-only, enforced** per provider (Claude `default` plus a `canUseTool`
  fence and `PreToolUse` hook, a shell command only if it reads (`claudeToolCallAllowedInSideChat`, `shellCommandIsReadOnly`);
  Codex read-only sandbox, where DAEX answers every approval request itself: a
  read runs, the rest is refused; OpenCode/Copilot `plan`, which it cannot leave; Droid `read-only`; Muse
  `denyUnmatched`; Pi `readOnly` plus shells that run only reads; Kimi `plan` plus an ACP fence).
  `updateSession` refuses raising access, and the brain refuses status reports
  (`daex chat note` and the like) from or about one.
- Hidden from lists unless `includeSideChats`.
- **Sending to the main chat** only when the user asks: `<send_to_main>…</send_to_main>`
  blocks are delivered at turn end (`forwardSideChatSendsToMain`).
- **Behind the main chat.** The main chat counts its turns that finish (not
  failed) after the fork: `sideChatTurnsBehind` on its state, summary, session
  row and roster row, reset by a new fork. Turns that finish while a side chat
  is being opened count too (`turnsMissedWhileOpening`). A side chat that reads
  the main chat's live session (Copilot mid-turn) never lags.
- **Reuse** (`reuse` on `chat.startSideChat`): `continue` (default; older
  clients) uses it as it is; `fresh` ends it and forks again from the latest
  turn, refusing when `expectedSideSessionId` names another side chat; `ask`
  (`/side`, the drawer row and the header mark) sends nothing to one that is
  behind and returns `needsChoice`, and the client holds the question in the
  side chat panel with **Start fresh from latest** / **Continue**. A fresh
  start forks before it ends the old side chat, so one that cannot fork (the
  main chat is mid-turn on a provider that forks only between turns) keeps it.
  Starts for one main chat, with their model switch and send, run one at a
  time (`serializeSideChatStart`). The CLI
  continues by default and notes "N turns behind; pass --fresh"; it takes
  `--fresh`, `--continue` and `--model`.
- **Answering**: the side chat's turn start and end push
  `session_meta_updated { sideChatAnswering }` to its main chat
  (`noteSideChatStatusChange`); summaries carry it live-only. The side-chat
  mark (header, Work row, drawer row; iOS header and row) swaps to a same-size
  spinner meanwhile. These status-only events refresh the session list without
  moving the main chat up it (`isSideChatStatusOnlyMetaEvent`); a client's
  heard value beats the row for 30 s only.
- `endSideChat` deletes it; deleting or archiving the main chat deletes it.
  Closing the Side chat tab (iOS: the X or a swipe) only hides it; **End** in
  the side chat panel's header ends it, after a confirm.
- Desktop shows a **Side chat** Work tool (`side-chat`, in Tools only while one
  exists); iOS a slide-up panel. Every call carries the main chat's pin
  (`chat.startSideChat` / `chat.endSideChat`).

## Spawn types and completion reporting

A chat can spawn another chat. The session carries `spawnKind = "subagent" |
"peer"` with `orchestrationParentSessionId` (`SPAWN_LINEAGE_FIELD_NAMES` in
`agentChatService.ts`). `subagent` (default) reports back; `peer` is side work
the parent does not wait on. The product never says "peer": the flag is
`--no-report`, the UI says "Started by <parent>", "Release from <parent>",
"Report back to <parent>".

Where it is set:

- `daex new chat --mode chat|cli [--no-report]` (`--type subagent|peer` also
  works). Both modes default the parent from `ADE_CHAT_SESSION_ID`; `--parent`
  overrides; `--no-parent` creates a top-level chat. An agent-created chat also
  records a passive `launchedBySessionId` from the RPC-stamped actor.
- `daex chat create --type subagent --provider <p> --model <m>`.
- The CTO's `spawnChat` defaults to `subagent`.

Rules:

- **Inherited permissions:** a new `subagent` chat or tracked CLI with no child
  mode inherits the level of a parent in Auto or Full access, translated to its provider; explicit
  restrictions, host policies and the ceiling still apply.
- **Decisions** go to the parent in the closing summary. A child's own
  `daex chat ask` is reported with `daex chat ask --clear --session <child>`.
- `parentIdentityKey` (`"cto"`), and `parentBotId` for a scout, are host-stamped
  on summaries and rows. A link to such a parent opens its page, never its chat.
- **Work list:** same-lane `subagent` chats and tracked CLI subagents are filed
  under their parent row; peers stay top-level. In a Lead's crew everything
  stays under the Lead: `subagent` and `peer`, any lane, any depth, and from
  the first moment of setup, unless a person took the chat over
  (`crewLeadIdOf`). `daex chat list` stays flat. See
  [Session sidebar](../terminals-and-sessions/ui-surfaces.md#session-sidebar-sessionlistpanetsx).

### A subagent's question reaches its parent

A child blocked on a question never ends its turn, so `relayChildQuestionToParent`
wakes the parent once per item (`hostContinuation.reason: "subagent_question"`)
with the question and exact `daex chat respond <child> --item <id> …` commands
(`describePendingInputForAgent`, `shared/pendingInputCommand.ts`). Not relayed:
approvals, secrets and user-only consent cards, a peer's questions, parents
outside this service.

- For user-only cards, `relayChildAwaitingUserToParent` tells the parent the
  child waits on the user (`subagent_awaiting_user`), also across machines to
  brains advertising `externalWakeNotices`.
- When the person answers a card an agent posted (e.g. a DAEX Cloud size
  request), the agent gets one `card_answer` wake.
- A scheduled wake does not fire while a card is open. `daex chat respond`
  answers via `chat.respondToInput`.

### Type-decided completion reporting

When a spawned chat completes a turn, `reportChildSpawnEnded` acts on the
child's current `spawnKind`.

- **`subagent`:** the parent is woken through `messageSession({ kind: "wake",
  metadata: { spawnCompletion } })` (inline steer for an active Claude or Codex
  parent). `AgentChatSpawnCompletion` carries child ids, status and the bounded
  report.
- **Routine progress** can go to the parent's transcript without starting a
  turn. A managed chat requests this with `daex chat note --quiet-report
  "Waiting on CI"`. The host checks the current turn, parent and continuation
  again at completion. It requires the same single PR watch or scheduled
  one-shot wake. A new message, failure, stop, hand raised for the user,
  pending input or missing continuation keeps normal delivery. A restart
  forgets the request. A quiet report uses the existing outbox and
  `spawn_completed` notice. Question and approval cards keep their own routes.
  Add the flag only to a status call already being made. A paused schedule
  does not qualify. Cancelling a watch or wake after the report has been
  saved leaves that report visible and does not restart the work.
- **Busy parent:** an inline report (or any agent's message) waits on a
  Claude parent's running foreground Bash; still unread after 5 s
  (`CLAUDE_DELIVERY_BASH_GRACE_MS`), that call goes to the background, as for
  a person's steer. Codex refuses steers while it auto-compacts, so the report
  goes on Codex's queue; when the compaction ends mid-turn it joins that turn
  (`steerCodexMessagesHeldByCompaction`), not the turn's end.
- **The report is the child's final message, lines kept**
  (`boundChildReport`, `childReportText.ts`, `CHILD_REPORT_MAX_CHARS` 3,500),
  keeping the **end** of a long reply behind a "start was cut" line.
- **Durable delivery:** with the brain's router, reports go through the brain's
  outbox (`router.queueLocal`, `crossScopeChats.ts`) under
  `~/.ade/cross-machine/`, retried 30 s to 5 min for up to 24 h. A tracked CLI
  child's reports to a chat go the same way; those to a CLI parent are held in
  memory only. One outbox file per brain endpoint. Restart recovery does not report a turn it is about
  to continue.
- **Batching:** for an idle parent, `createParentWakeBatcher` holds a result up
  to 15 s (`PARENT_WAKE_BATCH_HOLD_MS`) while siblings run, then wakes once.
- **A Lead's turn that never reached its provider:** the outbox already counts
  that report as delivered. `missedLeadReports.ts` keeps it with the chat and
  puts it in the prompt of the next turn. It starts no turn and adds no row.
  Only a refusal before the provider, or a Claude, Codex or Antigravity start
  that failed before the prompt went out, counts. A Stop, a takeover or an edit
  of the message ends the report. A queued message that starts its own turn
  carries saved reports too; a command or a message into a running turn does
  not. Antigravity drops text past its byte limit, so `runAcpTurn` adds only
  whole reports that fit in the bytes the message, its files and the earlier
  conversation leave free. The others wait.
- **`peer`:** nothing is posted; the child's card in the parent closes.
- `spawn_completed` notices fold per child (`foldSpawnCompletionLines`); a
  render-only `repeatCount` counts turns.

### A CTO parent gets one line

For a CTO parent the completion renders as one `system_notice`
(`formatCtoChildReportLine` in `ctoTurnContext.ts`: title · provider · outcome ·
PR #n). For normal reports the CTO wakes with the line plus the bounded report
(`hostContinuation` `cto_child_report`). The wake is sent first and the notice
written after, since the notice is the dedupe anchor.

### Takeover, parents and moves

- **Takeover:** `spawnKind` is mutable. Taking over (`daex chat demote`, banner,
  menu) sets `peer` and posts `spawn_takeover`; promoting restores `subagent`.
  The parent itself (the CTO or a scout, stamped as `actingAgentSessionId`)
  stopping reports is a release instead: wakes are dropped the same way, but
  no `spawn_takeover` note, `reportingTakenOver` stays false, and its next
  dispatch may turn reports back on.
  Talking to a child leaves reporting on. After takeover, a later parent
  dispatch cannot turn reports back on. Local batches and the Scout hourly
  queue drop pending wakes for that child while preserving sibling reports.
  Subsequent turns close the existing card without copying the new reply.
  A question waiting on a machine-name lookup rechecks the reporting link.
- **Parent deleted:** deleting a chat deletes its subagents too, at every depth
  and deepest first (`chatDeleteCascade.ts`). The delete waits up to 15 seconds
  for them, then they finish in the background. Independent chats it started
  (`peer`) stay, and so do all subagents of a CTO, a scout, or the copy a move
  left behind. Subagents in another project go when it is open, and those on
  another machine when it is awake. Non-cascade deletes with `keepSubagents: true`
  (excluding moved-away copies) still prune the deleted parent's host-level mirrored
  cards (`pruneMirroredCardsForDeletedParents`) and tombstone the deleted parent
  in `deletedParents` (persisted to `<stateDir>/deleted-parents.json`, bounded to
  1,024 entries / 30 days via `lockedSave` with last-writer-wins `clearedAt`
  markers so tombstones and heals converge across sibling brains and survive
  restarts) against stale remote heartbeats or local card re-opens (clearing in
  memory and on disk via `clearDeletedParent` when reopened under its own id,
  confirmed live in a booted scope, or accepting a completion delivery without a
  newer delete, while returning `"pending"` if an unbooted scope still holds its
  transcript on disk), without touching its
  subagents or Cloud provisioning. Undo and Recently
  deleted bring back one chat, not its subagents.
- **Parent gone:** a subagent that outlived its parent (its delete failed, or
  its machine was asleep) reports to the nearest live ancestor, up to the
  project's CTO (`childAncestry.ts`; deleted links in
  `.ade/cache/chat-sessions/deleted-parent-links.json`, 90 days). It is relinked
  with a `spawn_parent_relinked` notice. With nothing above, it is demoted to
  peer with one `spawn_parent_gone` notice. One that already reported its last
  turn and would fall to the CTO is settled instead, so the CTO is not woken
  for it.
- **Delivery failure:** the outbox retries for 24 h before noting it on the
  child; every completion logs `agent_chat.spawn_completion_routed`.
- **Through the account queue:** before a DAEX Cloud computer rests, reports
  for another cloud computer go to the account's queue
  (`handoffRemoteToCloudQueue`) carrying their give-up time (`wake.giveUpAt`).
  The receiver takes each wake on its own, so one held for its child's
  handshake never holds up the rest, and fails it unsent past that time (at
  most a day after the account took it). The sender keeps it and asks again at
  each later rest, and while awake at start and hourly
  (`askAboutHandedOffWakes`; the same message id queues nothing new), for up to
  7 days from first queue, while the account still keeps the row; one that
  never arrived is noted on the child and the forwarding copy.
- **Shared records:** `remote-children.json`, `moved-parent-grants.json`,
  `deleted-parents.json` and
  `external-chats.json` are shared by every brain on the home. Each write
  merges the file first under a `<file>.lock` (`withSyncFileLock`, strict: a
  lock it can't take, or a file it can't read, leaves the file as it is and the
  save reports failure). One that reads but does not parse is kept as
  `<file>.corrupt-<ms>` and this brain's records are written fresh. A wake no record here accepts reads the first two
  again; `deleted-parents.json` loads at startup (retrying on read failure), reloads
  when its file stamp changes, and retries dirty saves on the pump interval and at
  shutdown; an `external-chats.json` lookup that misses reads it again at most
  every 5 s, and a deleted copy's route whenever the file changed.
- **Changing the parent:** `chat.setParent` (`daex chat set-parent <session>
  --parent <chat> [--no-report]`, `--no-parent`), refusing self-parents and
  loops. An agent may move only its own chat, adopt an orphan, or release its
  own child (`actingAgentSessionId`).
- **Cross-machine moves keep the tree:** the capsule carries the parent and
  kind; the destination relinks local children of the moved chat, on a move
  back home too.
- **Reports follow a moved chat:** reports, scout answers and "awaiting you"
  notices reaching the old copy go on with the move's token
  (`forwardToMovedParent`, accepted through the destination's moved-parent
  grant). A forward counts only once the outbox saved it (`route` with
  `durable`). The old copy's own notice (`spawnCompletionMovedAway`) never
  counts as delivered. Deliveries wait while the move is `sending`. A forward
  that never arrives leaves a warning with the report on the old copy. A
  queued forward keeps the move's token on its outbox entry. A moved chat's own
  remote child on its old machine tries its own token when the move's is
  refused or held.
  A moved tracked CLI forwards the same way: its capsule carries the token,
  the destination records the grant, and the report is typed at the CLI's
  prompt there. Deleting the old copy keeps its forwarding
  (`rememberDeletedMovedCopy`): its children relink to the moved chat
  (`remote:<machine>:<chat>`), and the brain passes on reports still headed
  for the copy. On arrival, chats that reported to the copy the move left
  relink to the arrived chat. Chats that reported to an earlier copy keep
  that link: the copy may be live again ("Work here instead"), and when it is
  not, its forwarding passes their reports on.
- **Waits and automation steps follow a moved chat:** waits stay on the old
  machine. One whose chat moved still fires and times out there, and its wake
  goes on to the moved chat (`passMessageToMovedChat` in
  `movedChatForwarding.ts`). It travels as a notice (`hostMessageWake`) under
  `host.<reason>.<id>` with `hostReason` (`chat_wait`, `automation_message`),
  so the destination labels it and delivers it once. Text longer than the wire
  keeps is never cut: it stays whole on the old copy with a warning.
  Every notice dedupes on arrival by the ids on its `hostContinuation`, so a
  cloud queue replays notices after a restart. A wait target that moved never
  reads as idle. Waits hold while a move is `sending`. An automation's
  message step to a moved chat goes on the same way, and one sent while the move
  is `sending` waits in the outbox until it ends; any other step on a moved
  chat fails and says so. A message that can't go on is left on the old copy.

#### Mission ownership decides the wake

Wake versus quiet is the child's persisted `spawnKind`, never the latest human
message (`isHumanChildMessage` in `spawnMissionOwnership.ts` only counts them).
Host-authored inputs (`scheduledWake`, `spawnCompletion`, `agentRelay`,
`hostContinuation`, `orchestrationOrigin`, `spawnDispatch`, `boardMove`) are
never human.

**Provenance is host-authored**, never accepted from a caller:
`withTrustedAgentProvenance` (RPC edge, on `chat.messageSession`,
`chat.sendMessage`, `chat.steer`) strips every key in
`HOST_AUTHORED_MESSAGE_PROVENANCE_KEYS` and re-derives `spawnDispatch` (caller
is the persisted parent) or `agentRelay`. Positional invocation of those actions
is rejected. An `agentRelay` message reaches the model with one line naming the
sending agent and chat (`agentRelaySenderNote`, `chat/agentRelayNote.ts`);
slash commands get no note. The transcript never shows that note: it strips
the note (`withoutMessageSourceNote`, `shared/messageSourceNote.ts`, only on
a message whose metadata names another sender, or one DAEX passed on to a
moved chat, whose note travels in its text: `hasMessageSource`) and
names the sender on the message's own row from the metadata instead (see the scouts
doc, "Handoff rows and who sent a message"). `messageClearsAttentionMarkers(metadata)` is the one
predicate for whether a send clears attention markers. iOS mirrors the key list
in `SyncService.hostAuthoredChatMessageMetadataKeys`.

### CLI children

Chat and tracked CLI children can report to either a chat or a tracked CLI.
A CLI reports each detected finished turn and its process exit. An approval
prompt leaves the turn open. The report uses the last assistant message or
the terminal tail. An exit repeating the last reported reply stays quiet.
A CLI parent receives reports at its next free prompt. A child can use
`daex chat note --quiet-report` for progress with a live watch or wakeup,
or `--alert-parent` to flag a blocker. Both child types receive
`ADE_PARENT_CHAT_SESSION_ID` and `ADE_SPAWN_KIND` at launch.

### Inline card vs. quiet pill

A spawn emits inline `subagent_started` / `subagent_result` cards, so the
`subagent_spawned` notice sets `hasInlineCard: true` and the pill is suppressed.
Stopped cards keep the host's stop source and cause.

### Navigation and lineage surfacing

Every spawn surface routes through `navigateToSpawnedChat`
(`spawnNavigation.ts`). `spawnKind` and the parent are projected onto
`TerminalSessionSummary`. Words: "Subagent" means only an agent filed inside
its parent's thread (a native subagent, or a subagent chat in the parent's
lane). A chat in another lane that reports back is "managed":

- The parent's actions pane lists every managed chat under **Managing**
  (`buildChatChildRoster` / iOS `workChatChildRoster`), not only those the
  transcript names.
- The child shows one **Reporting to <parent>** link, in its header and in
  its actions pane. A CTO or scout parent opens its own page. A parent that is
  gone shows the link dimmed with the reason.
- Its Work row carries a small "reporting" arrow (no word chip). The tooltip
  and hover card name the parent.
- A peer (`spawnKind: "peer"`) keeps a **Started by** link on desktop.
  The chevron beside the link shows the parent and current chat, with
  **Take over** or **Hand back**. Closing the composer banner leaves this
  control available. The Work context menu and iOS long-press menu also
  let the person change reporting.

## IPC surface

Channel constants: `apps/desktop/src/shared/ipc.ts`; handlers:
`apps/desktop/src/main/services/ipc/registerIpc.ts`; renderer API:
`window.ade.agentChat.*` in `preload/preload.ts`. Most channels mirror a
`chat.*` runtime action. Read those files for the full list. Contracts worth
knowing:

- `ade.agentChat.getEventHistory` / `getEventHistoryPage` take one object;
  `sessionFound: false` vs `unavailable: true`; `hasOlderHistory` is
  authoritative ([transcript doc](transcript-and-turns.md#history-snapshots-scroll-back-and-misses)).
- `ade.agentChat.create` accepts `fastMode` / `fastTier`, caller-injected
  `mcpServers` and tristate `strictMcpConfig` ([Caller-injected MCP](#caller-injected-mcp)).
- `ade.agentChat.steer` returns `AgentChatSteerResult`; `cancelSteer({
  requireQueued: true })` refuses a row delivery already claimed;
  `dispatchSteer` delivers a staged row now (a refused Cursor inline dispatch
  answers `{ dispatchedAt: null }` without throwing; callers must read it).
- `ade.agentChat.interrupt` takes a stop mode; a queue-clearing mode settles
  Codex cards on every path.
- `ade.agentChat.stopTask` (one task, per the profile's `stop.perTask`), `restoreCancelledQueue` (8 s
  undo), `recoverCodexTurn` (one guarded recovery per turn).
- `ade.agentChat.respondToInput` is the unified pending-input answer;
  `dismissPendingInput` only for `providerMetadata.dismissible: true`.
- `ade.agentChat.delete` waits for Claude cron cancellation confirmation and
  leaves the chat unchanged on a provider timeout.
- `ade.agentChat.switchAccount` / `continueUsageLimitOnAlternate` move a Claude
  or Codex chat between accounts (owner-only; refused mid-turn).
- `ade.agentChat.modelCatalog({ mode?, refreshProvider? }, pin?)` answers for the
  machine that served it; composers pass their machine's pin.
  Opening the OpenAI list rechecks stale Codex models on that machine. Refresh
  asks again immediately. Checking or unchecking an online computer under a
  provider account refreshes that computer's model list in open composers.
  When Codex reports a revoked or expired sign-in,
  its bundled list cannot establish which models the account can use. Sign
  back in to Codex on the affected computer and refresh the list.
- `ade.agentChat.saveTempAttachment` (base64, 10 MB) /
  `copyTempAttachment` (local copy, 50 MB) /
  `ade.remoteRuntime.uploadChatAttachment` (streamed upload).
- `ade.agentChat.getImageDataUrl` reads only inside allowed roots (realpath
  containment).
- `ade.agentChat.getSubagentTranscript`, `listSubagents`, `getMainTranscript`
  (Claude-only provider view), `rewindFiles`, `getContextUsage` and
  `getClaudeUsage` (Claude `/usage` via `get_usage`).
- `ade.agentChat.event` (push) is the envelope stream.
- Provider connections live on `ade.ai.*` (third-party accounts inside
  OpenCode, Pi login, Cursor Cloud fleet). Cloud agents use `ade.cloudAgents.*`.

### Switching models and providers

A chat can change model or provider mid-conversation (`updateSession`). What
the next model gets depends on where it lands:

| Switch | Provider thread | What the next send carries |
|---|---|---|
| Same provider, same account and route | Kept (`teardownRuntime(…, { keepProviderThread: true })`); each provider applies the new model when it reopens the session | Nothing extra: the thread already holds the conversation |
| To a provider the chat never ran on | New thread | A compact replay of the whole chat |
| Back to a provider the chat ran on before | The thread it left there, resumed (`parkedProviderThreads.ts`) | Only the turns it missed, compact |
| Back, but the kept thread may not be resumed | New thread | A compact replay of the whole chat |

**Compact replay** (`crossProviderReplayFork.ts`, `detail: "compact"`): every
message word for word, one line per tool call (`[tool call: Read #16]
file_path=…`, `[command failed (exit 1) #42: npm test]`), no tool output, and a
note that turns a trim left out can be read with `daex chat read <id> --page`.
On 448 real chats it was about 83% smaller than the old full replay, and a
trim to fit dropped far fewer of the person's own messages. Tool output is
stale by the time another model reads it; the model re-reads files, or reads
one call's stored output back with `daex chat read <id> --tool <n>`, where `n`
is the `#n` on its line (the call's transcript sequence; only a line whose
call has output gets one). `chat.readToolOutput` scans the transcript
backwards (48 MB at most, `chatToolResultLookup.ts`) and returns the stored
row, cut to `--max-chars` (default 20,000) from the start. A call written as
more than one row before its result (Claude writes one with no arguments as
it starts) replays once, as its last row.
The full renderer is kept for counting import turns and for fitting replays
saved before this change.

**Kept threads.** A move to another provider keeps the thread the chat leaves
(`parkOutgoingProviderThread`): its pointer, the account, preset, key and
worktree it ran under, the last turn it finished (`heardThroughSequence`), its
context size and its prompt-cache lifetime. They are saved with the chat and
survive a restart. Claude's measured cache lifetime stays with the saved
thread. The clock uses the latest request time when available and otherwise
the completed turn's timestamp. Idle compaction and transcript-based thread
recovery stop at a handoff or reset. Codex's size comes from the last request's input count.
Successful compaction replaces the old size with the reported result or
leaves it unknown until the next measurement.

A move back resumes it unless:

- the account, preset, key, Pi profile or worktree changed;
- the history was rewritten since (an edit or rerun of a turn, a rewind);
- it already fills more than 80% of the new model's window, or the turns it
  missed would not all fit in the room it leaves (a thread of unknown size
  counts as 80% full);
- it is both cold (past its cache lifetime) and over 100k tokens, where
  re-reading it at full price costs more than a compact replay. DAEX keeps signed-in
  Codex threads regardless of age. This preserves continuity even when
  the provider does not reuse the cached prompt.

A move back that names no account returns to the account the kept thread
lives in, while that account is still signed in. Cloud agents (Cursor Cloud,
Devin Cloud), a thread under continuity recovery and a Claude thread never
written to are not kept.

**Every resume is confirmed.** OpenCode, Droid and the ACP agents open an
empty session when they cannot reopen a saved one, without an error. Before
the first send after a move back, or after another model on the same
provider, uses the thread, `confirmParkedThreadResume`
compares the session the provider really opened with the kept one; on a
mismatch it replaces the missed turns with a compact replay of the whole chat.
Codex, Claude and Pi fail loudly on a failed resume and take their own
recovery path.

**Native insert.** Codex and Copilot can add earlier messages to a session's
history without running the model, so a confirmed resume puts the missed
turns there as real user and assistant messages instead of as text in front
of the person's message: Codex through `thread/inject_items`, Copilot through
`importConversation` (`pendingMissedTurnsRange` records which turns, and the
staged text is dropped only once the provider accepts them; any failure sends
the text as before). Copilot echoes each imported message as a live event;
its bridge drops those by exact text (`CopilotRuntime.importedEchoes`). Pi,
Droid, Claude and OpenCode can append only user-role text, which gives the
model nothing the text does not, and Cursor, Muse and the ACP agents have no
way to append history, so they keep the text.

**Providers.** All 13 chat providers go through the same switch path. Claude,
Codex and Cursor already kept their thread on a same-provider switch;
OpenCode, Droid, Copilot, Pi, Muse and the ACP agents (Kimi, Qwen, Grok,
Devin, Antigravity) now do too. A CLI session cannot switch provider
(`agentCliSessionActions.ts`), so nothing here applies to the CLI surface.
The CTO gets the same behaviour; a CTO on a new thread still gets its static
block and the conversation tail instead of a replay.

### Handoff and fork

`ade.agentChat.handoff`: `mode: "brief"` sends a compact hidden first message
and may target another lane; `mode: "fork"` needs the same provider and keeps
the lane; `handoffNote` rides the brief or becomes a fork's first turn.

| Provider | Fork |
|---|---|
| Claude | SDK session pointer |
| Codex | `thread/fork` in a short-lived private app-server (`codexEphemeralFork.ts`); goals cleared |
| OpenCode | `session.fork` |
| Droid | SDK `session.fork()`, then reopen the source branch |
| Copilot | SDK session fork ([Copilot doc](copilot-sdk-provider.md#fork-and-rewind)) |
| Pi | Worker `fork` (`createBranchedSession`) |
| Cursor | No provider fork: the new agent gets the source transcript replayed (`buildFittedTranscriptReplay`) |

Cross-machine fork transports native history for Claude, Codex and OpenCode;
Cursor and Droid cross-machine handoffs are brief-only.

## Async questions and provider dialogs

### Async questions (a card you may ignore)

| Provider | Async questions | Reply channel | Dismissible |
|---|---|---|---|
| Codex | Yes (`agentMessage` `delivery: "async"`, 0.156+) | An ordinary user message (`responseMode: "message"`) | Yes (local) |
| Claude | No (`AskUserQuestion` blocks) | `canUseTool` result | No |
| Cursor, OpenCode, Droid, Pi, Copilot, Muse, ACP | No | — | No |

Dismissing writes `pending_input_resolved` (`cancelled`) plus "Question
dismissed".

### Claude dialog kinds (capability gate)

The SDK can ask the host to render dialogs (`onUserDialog` +
`supportedDialogKinds`). Declaring a kind DAEX cannot draw would park an
unanswerable dialog, so the list is a capability claim.

| Dialog kind | Declared | Decision |
|---|---|---|
| `resume_return` | Yes | Blocking card: Compact and continue / Keep full history / Don't ask again (`claudeResumeReturnDismissed` stops declaring it on this machine). |
| `refusal_fallback_prompt` | No | The refusal ends the turn; a mid-turn model switch would misattribute the turn. |
| anything else | No | Answers `{ behavior: "cancelled" }`. |

Lightweight and embedder-owned personal chats declare none.

### MCP elicitations, every provider

`mcpElicitation.ts` is the one layer: `buildMcpElicitationCard` turns any
provider's request into the card (form → `structured_question`, URL →
**Open authorization**, the link also in the text) and `mcpElicitationAnswer`
turns the answer into the MCP result (decline is the person's no; a cancel,
timeout or turn end is `cancel`). Claude (`buildClaudeElicitationHandler`),
Copilot, Cursor and ACP agents (`answerAcpElicitation`) wait on the shared card path
(`askMcpElicitation` → `parkLocalPendingInput`); Codex keeps its JSON-RPC
request in `runtime.approvals` for restart recovery and uses the same card and
translation. A deny-by-fallback host policy declines with a receipt. Forms are
never filled for the person (full-auto included); an automation run declines
through `refuseCardNobodyCanAnswer`. Cards wait for the person with no
cutoff; a turn quiet on an open card raises Needs you ([agent cards](agent-cards.md)).
Every card carries its descriptor in `providerMetadata.agentCard`. A form's enum is the server's own
choice list, so a persistent option (`ALLOW_RESOURCE_ALWAYS`) is reachable and
sent as picked; only Codex adds a session scope (`_meta.persist`).

Cursor (SDK 1.5.5 `local.onMcpElicitation`, local runs only) is link-only:
the worker forwards `mcp_elicitation_request` and the chat service shows the
URL card. Cursor retries the tool call the moment it gets `accept`, so the card
adds the SDK's normalized host and says to finish on the page first; **Open
authorization** opens the link without answering. A run that is cancelled or
ends first answers `cancel` in the worker and retires the card
(`mcp_elicitation_abandoned`). Cursor Cloud agents have no hook.

Providers without host elicitation (checked 2026-12-07): Droid 0.11.0 exposes only
its own permission and AskUser elicitations; Pi's MCP client (`pi-mcp` 1.8.0)
has no `elicitation/create` handler; Muse 1.5.5 has no elicitation API;
OpenCode 2.4.x forms carry its `question` tool, not MCP elicitation.

### The chat follows Claude's fallback model

When Claude Code retries a refused turn on its fallback model with session scope
(`system/model_refusal_fallback`), DAEX writes the fallback model to the session
(`followClaudeFallbackModel`); the save sends the model notice
(`session_meta_updated`).
`scope: "local"` changes nothing; presets and stored credentials keep their
model.

A query on a 5.6 model names the 5.5 model it replaced as its fallback model
(`claudeReplacedModelFallback`), for accounts that can't run 5.6 (zero data
retention without the 30-day setting). Chats and one-shot tasks
(`providerTaskRunner`) pass it; presets, stored keys, `--bg` runs and terminal
launches do not. Claude Code answers on 5.5 and sends `system/model_fallback`
(read in the CLI, not in the SDK types). DAEX shows a warning and, for
`trigger: "last_resort"`, follows the fallback the same way and moves the live
query onto it, so later turns don't fail over again. A model switch starts a new
Claude runtime, so its fallback always matches its model.

Both follows also record the model as `fellBackToModelId` (saved, in the
summary, and in `session_meta_updated` with the model group). While the chat is
on that model, desktop and iPhone hide the "newer version" strip, which would
offer back the model that just failed. The warning says in one sentence what
changed and why, and stays in view when the turn folds (`classifySystemNotice`;
iPhone `workTurnFoldNoticeRole`). For the data-retention error its detail says
how to get the newer model back.

### Title refinement

After the first completed run DAEX re-asks for a title once with the run's output
(`maybeAutoTitleSession({ mode: "refine" })`), only for a title DAEX wrote in
this process. Forks carry their source's context into the first title prompt.

## Provider accounts

Claude and Codex keep a signed-in identity in one config directory
(`CLAUDE_CONFIG_DIR`, `CODEX_HOME`). A DAEX **provider account** ("instance") is
that directory plus a label. The launch environment carries the variable and
leaves `HOME` unchanged. [OpenCode accounts](opencode-integration.md#accounts-and-cloud-logins)
belong to individual integrations on each computer and use a separate account
switcher. The following rules apply to Claude and Codex.

- Registry: machine-local `provider-instances.json` under the DAEX home; new
  accounts get `<ADE_HOME>/provider-homes/<provider>/<instanceId>/`. The default
  account is synthesized from the machine's existing login.
- **A chat's account is pinned to the chat** (`instanceId`). New chats record
  their launch account; older chats are tied once by
  `findInstanceHoldingThread`. Forks run as the source's account.
- A new launch can name its account (composer `⋯` → Account; `daex chat create
  --instance <id>`).
- **Switching a chat's account** (`chat.switchAccount`, `daex chat
  switch-account`) copies the thread file to the other home
  (`moveChatToAccount`); refused mid-turn and for saved keys or custom providers.
- A Claude resume never quietly starts blank: a missing thread is copied from
  the account with the newest copy (`ensureClaudeThreadInSessionHome`), else
  continuity recovery.
- Before Claude resumes, DAEX keeps parallel tool calls together when the
  provider request and message IDs match, even if a tool result came back
  between calls. It separates distinct requests that reused a message ID.
  Older transcripts without request IDs use the order of assistant and user rows.
- **Injection happens once, in `buildAgentRuntimeEnv`.**
- A removed account falls back to the default and forgets the thread pointer.
  Removing an account deletes nothing on disk.
- CLI: `daex providers accounts list|add|remove|rename|default`.

## Harness presets

A **harness preset** pairs a harness with a source of intelligence (account,
stored key, or supported proxy subscription) plus model, effort and subagent
pins. Claude accounts work only in Claude Code. A Claude subscription on
DAEX Cloud requires a CLI session. Presets carry no permission mode. See
[harness presets](../onboarding-and-settings/harness-presets.md).

- `presetId` (or `credentialId`) travels on create args, session, summary and
  CLI launch metadata; the lane's runtime resolves it
  (`harnessPresetLaunch.ts`). No key crosses IPC or sync.
- Injection happens in `buildAgentRuntimeEnv`, on top of the account patch.
- Unsupported is a value (`{ unsupported: "<reason>" }`): the chat runs on the
  harness's own sign-in with a notice.
- Create with only `presetId` records the preset's harness and model.

### Capability gate

| Harness | Key source | Subscription source | Preset in CLI mode | Subagent model |
|---|---|---|---|---|
| Claude Code | Yes | Yes | Yes | Yes |
| Codex CLI | Yes | Yes | Yes | No |
| OpenCode | Yes (needs an endpoint) | Yes | Yes | No |
| Droid | Yes | Yes (proxy) | Yes | No |
| Qwen Code | Yes | Yes (proxy) | Yes | No |
| Kimi | Yes | Yes (proxy) | Yes | No |
| Grok | Yes | Yes (proxy) | Yes | Yes |
| GitHub Copilot | Yes | Yes (proxy) | Yes | No |
| Pi | Yes | Yes (proxy) | Yes | No |
| Cursor | No | No | **No** | No |

Harnesses are `HARNESS_PRESET_BODIES` (`shared/harnessPresets.ts`); Muse, Devin and Antigravity are not among them. The CLI-mode gate is
`CLI_PRESET_GATED_HARNESSES` in `shared/harnessPresetCliGate.ts`.

## Configuration

Chat config keys (project config service; read `AiConfig` in
`shared/types/config.ts`):

| Key | Meaning |
|---|---|
| `ai.permissions.providers.*` | Per-provider permission defaults (the only source `resolveChatConfig` reads). |
| `ai.customProviders`, `ai.customModelSlugs` | Custom OpenAI/Anthropic-compatible providers and extra model slugs (both in `coerceAiConfig` and `mergeAiConfig`). |
| `ai.chat.piExtensionsEnabled` | Load Pi extensions in chat (default true). |
| `ai.chat.claudePluginUiEnabled` | Draw Claude mod UI (default false). |
| `ai.chat.codexPromptSuggestionsEnabled` / `ai.chat.promptSuggestionsEnabled` | Next-prompt suggestions (Codex default true; Claude and other providers default false). |
| `ai.chat.smartDecisionsEnabled` | Jev master switch (default true); groups `smartChatStatusEnabled`, `smartSettleNudgeEnabled`, `modelHintMode`, `smartPaletteEnabled`, `smartLaneEmojiEnabled` (`jevEnabled` in `shared/jevSettings.ts`). |
| `ai.chat.scheduledWorkPaused` | Pause all scheduled work. |

### Jev decisions

`main/services/jev/jevService.ts` asks the Jev decision model typed questions
(`noul`, `choice`, `score`; `shared/types/jev.ts`). `decide(…)` answers every
question or returns `null` ("use your existing logic") on any failure; it never
throws or shows an error.

- **Smart helper** tries OpenCode's free daily allowance per network, then
  the DAEX bonus through `POST /jev/systemone`, capped per account per day.
  If neither answers, features use their built-in rules. Jev never reads
  an OpenCode login or spends a user's Console balance.
- `JEV_ROUTES` contains only `free` and `bonus`. `jevTally.ts` preserves
  historical `zen_credit` counts. The compatibility field `JevStatus.zen`
  always reports `not_signed_in`.
- **Resilience:** 1.5 s interactive / 4 s background timeouts; per-route
  breakers; ≤ 4 calls in flight; a 10-minute cache.
- `ai.jevDecide` / `ai.jevStatus` are remote read actions, called with the
  machine's pin. `feature` is the closed union `JEV_FEATURES`.

### Next prompt suggestions

After a turn the empty prompt box shows a one-line guess (Tab fills, Esc hides).
Claude Code sends its own (`promptSuggestions`) when `ai.chat.promptSuggestionsEnabled`
is turned on (off by default); DAEX never adds a second call for Claude.
Others get one from `chat/nextPromptSuggestion.ts` (one cheap call after a
clean turn, ≤ 120 chars). Codex falls back to `thread/sample`
(`codexThreadSample.ts`, 0.164+). Both are live-only `prompt_suggestion` events.

## Related docs

- [Pop-out chat window](pop-out-window.md)
- [Cross-machine session handoff](../sync-and-multi-device/cross-machine-session-handoff.md)
- [Personal chats](../personal-chats/README.md)
- [DAEX SDK](../sdk/README.md) (`@daex-dev/sdk`, `@daex-dev/chat-ui`)
- [Agents](../agents/README.md), [CTO](../cto/README.md)
- [Terminals and sessions](../terminals-and-sessions/README.md)
- [Search](../search/README.md): chat transcripts are FTS-indexed per message.
