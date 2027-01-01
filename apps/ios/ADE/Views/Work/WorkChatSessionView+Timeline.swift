import SwiftUI
import UIKit
import AVKit

extension WorkChatSessionView {
  /// Id of the assistant message still receiving streaming deltas, or nil
  /// when no turn is active. Only the LAST message qualifies, and only while
  /// the session is actively streaming — that message's bubble parses its
  /// markdown through the bounded streaming parser; every completed message
  /// keeps the whole-text block cache path.
  var streamingAssistantMessageId: String? {
    frame?.streamingAssistantMessageId
  }

  @ViewBuilder
  func timelineRenderEntryView(
    for entry: WorkTimelineRenderEntry,
    streamingAssistantMessageId: String?
  ) -> some View {
    let isReplyHighlighted = highlightedReplyEntryId == entry.sourceEntryId
    Group {
      switch entry.payload {
      case .entry(let timelineEntry):
        timelineEntryView(
          for: timelineEntry,
          streamingAssistantMessageId: streamingAssistantMessageId
        )
      case .assistantMarkdownBlock(let model):
        WorkAssistantMarkdownBlockRow(
          model: withAssistantReactionOverride(model),
          onCopyMessage: { copyAssistantMarkdown(messageId: model.messageId) },
          onOpenFullOutput: { openAssistantMessageFullOutput(messageId: model.messageId) },
          onTapReplyTo: { targetKey in jumpToReplyTarget(targetKey) }
        )
        .equatable()
      case .userSegment(let model):
        WorkChatMessageBubble(
          message: model.message,
          userSegment: model.segment,
          onRunUnprocessed: onRunUnprocessedMessage,
          onEditUnprocessed: onEditUnprocessedMessage,
          onDismissUnprocessed: onDismissUnprocessedMessage,
          onOpenFullOutput: {}
        )
        .equatable()
      case .assistantMonospaced(let model):
        WorkAssistantMonospacedRow(
          model: withAssistantReactionOverride(model),
          onCopyMessage: { copyAssistantMarkdown(messageId: model.messageId) },
          onOpenFullOutput: { openAssistantMessageFullOutput(messageId: model.messageId) },
          onTapReplyTo: { targetKey in jumpToReplyTarget(targetKey) }
        )
        .equatable()
      }
    }
    .padding(.vertical, isReplyHighlighted ? 3 : 0)
    .background(
      isReplyHighlighted
        ? RoundedRectangle(cornerRadius: 12, style: .continuous).fill(ADEColor.warning.opacity(0.14))
        : nil
    )
    .animation(.easeOut(duration: 0.25), value: isReplyHighlighted)
  }

  // MARK: - Reply-to jump

  var replyJumpContext: WorkReplyJumpContext {
    WorkReplyJumpContext { targetKey in
      jumpToReplyTarget(targetKey)
    }
  }

  private func replyTargetMatch(for targetKey: String) -> (sourceEntryId: String, rowId: String)? {
    for entry in timelinePresentation.visibleEntries {
      guard case .message(let msg) = entry.payload,
            msg.role == "user",
            msg.userReactionKeys.contains(targetKey) else { continue }
      let rowId = visibleTimelineRenderEntries.first(where: { $0.sourceEntryId == entry.id })?.id ?? entry.id
      return (entry.id, rowId)
    }
    return nil
  }

  private static let maxReplyJumpOlderPages = 12

  @MainActor
  func jumpToReplyTarget(_ targetKey: String) {
    if let match = replyTargetMatch(for: targetKey) {
      pendingReplyJumpTargetKey = nil
      pendingReplyJumpPagesLoaded = 0
      pendingReplyJumpLoading = false
      pendingReplyJumpAwaitingHostSnapshot = false
      highlightAndScrollToReplyEntry(sourceEntryId: match.sourceEntryId, rowId: match.rowId)
      return
    }
    pendingReplyJumpTargetKey = targetKey
    pendingReplyJumpPagesLoaded = 0
    pendingReplyJumpLoading = false
    pendingReplyJumpAwaitingHostSnapshot = false
    continuePendingReplyJump()
  }

  @MainActor
  func resolvePendingReplyJumpIfLoaded() {
    guard pendingReplyJumpTargetKey != nil else { return }
    continuePendingReplyJump()
  }

  @MainActor
  func continuePendingReplyJump(allowImmediateDeferralRetry: Bool = true) {
    guard let targetKey = pendingReplyJumpTargetKey else { return }
    if let match = replyTargetMatch(for: targetKey) {
      pendingReplyJumpTargetKey = nil
      pendingReplyJumpPagesLoaded = 0
      pendingReplyJumpLoading = false
      pendingReplyJumpAwaitingHostSnapshot = false
      highlightAndScrollToReplyEntry(sourceEntryId: match.sourceEntryId, rowId: match.rowId)
      return
    }
    // First reveal any already-loaded buffered entries above the current paging window.
    if hiddenTimelineCount > 0 {
      let revealCount = (frame?.visibleTimelineCount ?? workTimelinePageSize) + hiddenTimelineCount
      let currentEntries = ctoLive != nil ? visibleTimelineRenderEntries : timelinePresentation.renderEntries
      olderRevealRequested = OlderRowsReveal(visibleCount: revealCount, renderEntries: currentEntries)
      thread.updateOverlays { $0.visibleTimelineCount = revealCount }
      return
    }
    guard !pendingReplyJumpLoading else { return }
    if !canPageOlderHistoryNow {
      pendingReplyJumpTargetKey = nil
      pendingReplyJumpPagesLoaded = 0
      pendingReplyJumpLoading = false
      pendingReplyJumpAwaitingHostSnapshot = false
      reactionToast = ADEToastMessage(text: "Original message unavailable offline", kind: .info)
      return
    }
    if frame?.hasOlderHistory == true,
       pendingReplyJumpPagesLoaded < Self.maxReplyJumpOlderPages,
       let loadOlder = onLoadOlderTranscript {
      pendingReplyJumpLoading = true
      pendingReplyJumpAwaitingHostSnapshot = false
      pendingReplyJumpPagesLoaded += 1
      let requestedSessionId = session.id
      let requestedTargetKey = targetKey
      Task { @MainActor in
        let result = await loadOlder()
        guard session.id == requestedSessionId, pendingReplyJumpTargetKey == requestedTargetKey else { return }
        pendingReplyJumpLoading = false
        if !result.succeeded {
          pendingReplyJumpTargetKey = nil
          pendingReplyJumpPagesLoaded = 0
          pendingReplyJumpAwaitingHostSnapshot = false
          reactionToast = ADEToastMessage(text: "Original message unavailable", kind: .info)
          return
        }
        if let deferralReason = result.deferralReason {
          pendingReplyJumpPagesLoaded = max(0, pendingReplyJumpPagesLoaded - 1)
          switch deferralReason {
          case .awaitingHostSnapshot:
            if frame?.hostSnapshotReceived == true {
              if allowImmediateDeferralRetry {
                continuePendingReplyJump(allowImmediateDeferralRetry: false)
              } else {
                pendingReplyJumpTargetKey = nil
                pendingReplyJumpPagesLoaded = 0
                pendingReplyJumpAwaitingHostSnapshot = false
                reactionToast = ADEToastMessage(text: "Original message unavailable", kind: .info)
              }
            } else if isLive || canPageOlderHistoryWhileOffline {
              pendingReplyJumpAwaitingHostSnapshot = true
            } else {
              pendingReplyJumpTargetKey = nil
              pendingReplyJumpPagesLoaded = 0
              pendingReplyJumpAwaitingHostSnapshot = false
              reactionToast = ADEToastMessage(text: "Original message unavailable offline", kind: .info)
            }
          case .alreadyLoading:
            // An in-flight load's frame may already have applied before we
            // resumed; check for the target now, allow at most one retry, and
            // never stall silently waiting for a frame that will not come.
            if let match = replyTargetMatch(for: requestedTargetKey) {
              pendingReplyJumpTargetKey = nil
              pendingReplyJumpPagesLoaded = 0
              pendingReplyJumpAwaitingHostSnapshot = false
              highlightAndScrollToReplyEntry(sourceEntryId: match.sourceEntryId, rowId: match.rowId)
            } else if allowImmediateDeferralRetry {
              await Task.yield()
              guard session.id == requestedSessionId, pendingReplyJumpTargetKey == requestedTargetKey else { return }
              continuePendingReplyJump(allowImmediateDeferralRetry: false)
            } else {
              pendingReplyJumpTargetKey = nil
              pendingReplyJumpPagesLoaded = 0
              pendingReplyJumpAwaitingHostSnapshot = false
              reactionToast = ADEToastMessage(text: "Original message unavailable", kind: .info)
            }
          case .noCursor:
            pendingReplyJumpTargetKey = nil
            pendingReplyJumpPagesLoaded = 0
            pendingReplyJumpAwaitingHostSnapshot = false
            reactionToast = ADEToastMessage(text: "Original message unavailable", kind: .info)
          }
          return
        }
        // The page has it, but the transcript does not have the page's rows
        // yet: the jump runs when they are in (`resolvePendingReplyJumpIfLoaded`).
        if replyTargetMatch(for: requestedTargetKey) != nil { return }
        continuePendingReplyJump()
      }
      return
    }
    pendingReplyJumpTargetKey = nil
    pendingReplyJumpPagesLoaded = 0
    pendingReplyJumpLoading = false
    pendingReplyJumpAwaitingHostSnapshot = false
    reactionToast = ADEToastMessage(text: "Original message unavailable", kind: .info)
  }

  @MainActor
  private func highlightAndScrollToReplyEntry(sourceEntryId: String, rowId: String) {
    highlightedReplyEntryId = sourceEntryId
    transcriptScroller.scrollToRow(id: rowId, reason: "reply-to-jump")
    ADEHaptics.light()
    Task { @MainActor in
      try? await Task.sleep(nanoseconds: 2_000_000_000)
      if highlightedReplyEntryId == sourceEntryId {
        highlightedReplyEntryId = nil
      }
    }
  }

  // MARK: - The person's reactions on CTO answers

  /// The reaction context the CTO thread's cells read; nil on every other chat.
  var assistantReactionContext: WorkAssistantReactionContext? {
    guard onReactToAssistantMessage != nil else { return nil }
    return WorkAssistantReactionContext { targetKey, current, emoji, part in
      reactToAssistantMessage(targetKey: targetKey, current: current, emoji: emoji, part: part)
    }
  }

  /// Shows the pick (or removal) at once, sends it to the chat's machine, and
  /// reverts if the machine refuses.
  @MainActor
  func reactToAssistantMessage(targetKey: String, current: String?, emoji: String?, part: WorkChatReactionPart?) {
    guard let send = onReactToAssistantMessage else { return }
    let existingOverride = assistantReactionOverrides[targetKey]
    let shown: String?
    if let part {
      if let entry = existingOverride?.parts[part.id] {
        shown = entry?.emoji
      } else {
        shown = current
      }
    } else {
      if let wholeOverride = existingOverride?.whole {
        shown = wholeOverride
      } else {
        shown = current
      }
    }
    guard shown != emoji else { return }
    var nextOverride = existingOverride ?? WorkAssistantReactionOverride()
    if let part {
      nextOverride.parts[part.id] = emoji.map { WorkAssistantPartReaction(id: part.id, quote: part.quote, emoji: $0) }
    } else {
      nextOverride.whole = .some(emoji)
    }
    assistantReactionOverrides[targetKey] = nextOverride
    ADEHaptics.light()
    Task { @MainActor in
      do {
        try await send(targetKey, emoji, part)
      } catch {
        // Only undo our own pick: a newer one may have replaced it meanwhile.
        if var live = assistantReactionOverrides[targetKey] {
          if let part {
            if live.parts[part.id]??.emoji == emoji {
              if let prev = existingOverride?.parts[part.id] {
                live.parts[part.id] = prev
              } else {
                live.parts.removeValue(forKey: part.id)
              }
            }
          } else if live.whole == .some(emoji) {
            live.whole = existingOverride?.whole
          }
          assistantReactionOverrides[targetKey] = live.isEmpty ? nil : live
        }
        ADEHaptics.error()
        reactionToast = ADEToastMessage(
          text: emoji == nil ? "Couldn't remove your reaction" : "Couldn't add your reaction",
          kind: .failure,
          detail: error.localizedDescription
        )
      }
    }
  }

  /// Drops each optimistic pick the transcript now shows itself.
  func pruneAssistantReactionOverrides() {
    guard !assistantReactionOverrides.isEmpty else { return }
    var remaining = assistantReactionOverrides
    for entry in timelinePresentation.visibleEntries {
      guard case .message(let message) = entry.payload,
            message.role == "assistant",
            let key = message.assistantReactionKey,
            var override = remaining[key] else { continue }
      if let whole = override.whole, message.assistantReaction == whole {
        override.whole = nil
      }
      for (partId, expected) in override.parts {
        let actual = message.assistantPartReactions.first(where: { $0.id == partId })?.emoji
        if actual == expected?.emoji {
          override.parts.removeValue(forKey: partId)
        }
      }
      remaining[key] = override.isEmpty ? nil : override
    }
    if remaining != assistantReactionOverrides {
      assistantReactionOverrides = remaining
    }
  }

  private func mergedPartReactions(
    _ base: [WorkAssistantPartReaction],
    overrides: [String: WorkAssistantPartReaction?]
  ) -> [WorkAssistantPartReaction] {
    guard !overrides.isEmpty else { return base }
    var result = base
    for (partId, overrideEntry) in overrides {
      if let overrideEntry {
        if let idx = result.firstIndex(where: { $0.id == partId }) {
          result[idx] = overrideEntry
        } else {
          result.append(overrideEntry)
        }
      } else {
        result.removeAll { $0.id == partId }
      }
    }
    return result
  }

  func withAssistantReactionOverride(_ message: WorkChatMessage) -> WorkChatMessage {
    guard !assistantReactionOverrides.isEmpty, message.role == "assistant",
          let key = message.assistantReactionKey,
          let override = assistantReactionOverrides[key] else { return message }
    var message = message
    if let whole = override.whole {
      message.assistantReaction = whole
    }
    if !override.parts.isEmpty {
      message.assistantPartReactions = mergedPartReactions(message.assistantPartReactions, overrides: override.parts)
    }
    return message
  }

  func withAssistantReactionOverride<Row: WorkAssistantReactionRow>(_ row: Row) -> Row {
    guard let override = row.reaction.key.flatMap({ assistantReactionOverrides[$0] }) else { return row }
    var row = row
    if let whole = override.whole {
      row.reaction.emoji = whole
    }
    if !override.parts.isEmpty && row.reaction.isLastRow {
      row.reaction.partReactions = mergedPartReactions(row.reaction.partReactions, overrides: override.parts)
    }
    return row
  }

  /// The whole answer on its own screen, via "Open full response" in the
  /// assistant message context menu. Assistant messages render whole in the
  /// transcript, so this is not a "see what was cut" affordance — it is the
  /// searchable, independently scrollable surface for a very long answer.
  @MainActor
  /// The CTO's background-tasks row stops a native helper the way its card would.
  var ctoStopHelper: (@MainActor (WorkSubagentSnapshot) async -> Void)? {
    onStopSubagentTask.map { stop in { snapshot in await stop(snapshot.taskId) } }
  }

  func openAssistantMessageFullOutput(messageId: String) {
    guard let markdown = assistantMarkdown(messageId: messageId) else { return }
    outputViewer.present(
      WorkOutputViewerRequest(title: "Response", text: markdown, kind: .text)
    )
  }

  func copyAssistantMarkdown(messageId: String) {
    guard let markdown = assistantMarkdown(messageId: messageId) else { return }
    UIPasteboard.general.string = markdown
  }

  private func assistantMarkdown(messageId: String) -> String? {
    guard let message = timelineMessage(id: messageId) else { return nil }
    return (message.assistantPreview ?? workAssistantMessagePreview(
      message.markdown, streaming: messageId == streamingAssistantMessageId
    )).text
  }

  /// The transcript message with this id, from what is shown first.
  func timelineMessage(id messageId: String) -> WorkChatMessage? {
    for entry in visibleTimeline.reversed() {
      if case .message(let message) = entry.payload,
         message.id == messageId {
        return message
      }
    }
    for entry in timelineSnapshot.timeline.reversed() {
      if case .message(let message) = entry.payload,
         message.id == messageId {
        return message
      }
    }
    return nil
  }

  /// The selection sheet for one message: select any range, copy it, or (on
  /// a finished agent reply whose host takes comments) comment on it.
  @ViewBuilder
  func messageTextSelectionSheet(_ intent: WorkMessageTextSelectionIntent) -> some View {
    if let message = timelineMessage(id: intent.messageId) {
      let isAssistant = message.role == "assistant"
      let preview = isAssistant
        ? (message.assistantPreview ?? workAssistantMessagePreview(message.markdown))
        : nil
      let isStreaming = message.id == streamingAssistantMessageId
      let createComment = isAssistant ? onCreateThreadComment : nil
      let commentKey = createComment != nil && !isStreaming ? message.threadCommentKey : nil
      let unavailableReason: String? = {
        guard createComment != nil else { return nil }
        if isStreaming { return "You can comment once the reply finishes." }
        if message.threadCommentKey == nil { return "This reply can't take comments." }
        return nil
      }()
      WorkMessageTextSelectionSheet(
        intent: intent,
        markdown: preview?.text ?? workTextWithoutLeadingThreadReview(message.markdown),
        monospaced: preview?.usesMonospacedRendering ?? false,
        commentKey: commentKey,
        commentUnavailableReason: unavailableReason,
        onCreateComment: createComment,
        onCommentAdded: {
          reactionToast = ADEToastMessage(
            text: "Comment added",
            kind: .success,
            detail: "It goes with your next message."
          )
        }
      )
      .presentationDragIndicator(.visible)
    } else {
      ContentUnavailableView(
        "Message not found",
        systemImage: "text.badge.xmark",
        description: Text("This message is no longer in the chat.")
      )
      .presentationDetents([.medium])
    }
  }

  @ViewBuilder
  func timelineEntryView(
    for entry: WorkTimelineEntry,
    streamingAssistantMessageId: String?
  ) -> some View {
    switch entry.payload {
    case .message(let message):
      WorkChatMessageBubble(
        message: withAssistantReactionOverride(message),
        isStreaming: message.id == streamingAssistantMessageId,
        refreshDisabled: isStreamingTurn || sessionStatus == "active" || sessionStatus == "ended",
        onRunUnprocessed: onRunUnprocessedMessage,
        onEditUnprocessed: onEditUnprocessedMessage,
        onDismissUnprocessed: onDismissUnprocessedMessage,
        onOpenFullOutput: { openAssistantMessageFullOutput(messageId: message.id) },
        onTapReplyTo: { targetKey in jumpToReplyTarget(targetKey) }
      )
      .equatable()
    case .toolCard(let toolCard):
      timelineToolCard(toolCard, entryId: entry.id)
    case .eventCard(let card) where ctoLive != nil && ctoThreadHidesCard(card):
      // The CTO thread keeps its plumbing out of sight (as on desktop).
      EmptyView()
    case .eventCard(let card):
      timelineEventCard(card, entryId: entry.id)
    case .adeCard(let card):
      // The resume pill owns the usage-limit story once the host computes one.
      // Leaving the quota card up beside it would state the same fact twice, in
      // two different tones, with two different sets of buttons.
      if card.isHiddenAfterDismiss
        || (card.variant == "claude_session_quota" && chatSummaryContext.usageLimitResume != nil) {
        EmptyView()
      } else if card.variant == WorkMcpAppLimits.cardVariant {
        // An MCP App: the page a server ships with a tool, run in a web view
        // of its own. Where this phone cannot run it, its fallback text stands.
        WorkMcpAppCardView(card: card)
      } else if let link = card.phoneLink {
        // The link a plan card answered here came back with: one tap opens it.
        WorkApplePhoneLinkCard(card: card, link: link, sessionId: session.id)
      } else if let pick = card.devicePick {
        // Where iPhone, Android or Mac app work runs in this chat, with Change.
        WorkDevicePickLine(facts: pick, sessionId: session.id, canChange: providerSignInAllowed)
      } else if card.toolHold != nil || card.variant == cloudTierRequestVariant {
        WorkSessionActionCard(card: card, sessionId: session.id, canAct: providerSignInAllowed)
      } else if card.variant == "lane_setup", let launchStore = SyncService.shared?.chatLaunchStore {
        // The instant-lane setup record. Rendered from the live launch snapshot
        // while this device holds one, from the card's own rows otherwise.
        WorkLaneSetupTranscriptCard(card: card, store: launchStore)
      } else {
        WorkAdeCardView(
          card: card,
          // Live for its own turn, one line ("CI · PR #490  18✓ 3✕") after.
          isExpanded: cardIsExpanded(card.id, entryId: entry.id, keepsOpenWhileLive: true),
          onToggle: { toggleCard(card.id, entryId: entry.id, keepsOpenWhileLive: true) },
          onAction: card.variant == "claude_session_quota"
            ? { action in
              if action.id == "fork-local" {
                Task { await onForkChatInLane?() }
              }
            }
            : nil,
          isAtRest: workAdeCardIsAtRest(card, computerAtRest: cloudComputerAtRest)
        )
        .equatable()
      }
    case .commandCard(let commandCard):
      WorkCommandCardView(
        card: commandCard,
        isExpanded: cardIsExpanded(commandCard.id, entryId: entry.id),
        onToggle: { toggleCard(commandCard.id, entryId: entry.id) }
      )
      .equatable()
    case .fileChangeCard(let fileChangeCard):
      WorkFileChangeCardView(
        card: fileChangeCard,
        isExpanded: cardIsExpanded(fileChangeCard.id, entryId: entry.id),
        onToggle: { toggleCard(fileChangeCard.id, entryId: entry.id) }
      )
      .equatable()
    case .subagent(let row) where ctoLive != nil && row.kind != .backgroundCommand:
      // The CTO thread draws what it started as quiet rows, not cards (as on desktop).
      let tracked = row.snapshot.turnId.flatMap { ctoTurnTrackedSpawns.trackedByTurnAndSession[$0] } ?? [:]
      CtoSpawnRowsView(rows: [row], sessionProvider: chatSummaryContext.provider, onOpen: onSelectSubagent, onStop: ctoStopHelper, onOpenDetail: onOpenSubagentDetail, childTitle: childChatTitle, trackedBySessionId: tracked, accent: ctoLive?.look.ctoAccent ?? ADEColor.ctoAccent)
    case .subagentGrid(let model) where ctoLive != nil:
      let tracked = model.rows.first?.snapshot.turnId.flatMap { ctoTurnTrackedSpawns.trackedByTurnAndSession[$0] } ?? [:]
      CtoSpawnRowsView(rows: model.rows, sessionProvider: chatSummaryContext.provider, onOpen: onSelectSubagent, onStop: ctoStopHelper, onOpenDetail: onOpenSubagentDetail, childTitle: childChatTitle, trackedBySessionId: tracked, accent: ctoLive?.look.ctoAccent ?? ADEColor.ctoAccent)
    case .subagentStoppedGroup(let model) where ctoLive != nil:
      // A run of stopped children stays spawn rows, not a "N agents stopped" card.
      let tracked = model.rows.first?.snapshot.turnId.flatMap { ctoTurnTrackedSpawns.trackedByTurnAndSession[$0] } ?? [:]
      CtoSpawnRowsView(rows: model.rows, sessionProvider: chatSummaryContext.provider, onOpen: onSelectSubagent, onStop: ctoStopHelper, onOpenDetail: onOpenSubagentDetail, childTitle: childChatTitle, trackedBySessionId: tracked, accent: ctoLive?.look.ctoAccent ?? ADEColor.ctoAccent)
    case .subagent(let row):
      WorkSubagentTimelineRowView(
        row: row,
        onStop: onStopSubagentTask.map { stop in
          { snapshot in await stop(snapshot.taskId) }
        }
      )
    case .subagentGrid(let model):
      WorkSubagentTimelineGridView(
        model: model,
        onStop: onStopSubagentTask.map { stop in
          { snapshot in await stop(snapshot.taskId) }
        }
      )
    case .subagentStoppedGroup(let model):
      WorkSubagentStoppedGroupCardView(
        model: model,
        isExpanded: cardIsExpanded(model.id, entryId: entry.id),
        onToggle: { toggleCard(model.id, entryId: entry.id) }
      )
    case .toolGroup(let group) where ctoLive != nil:
      // The CTO thread draws its state changes as chips; every other tool
      // call stays behind the working line and the activity sheet. A group
      // with no chip is not a row at all (`ctoThreadEntries`).
      let spawns = ctoTurnTrackedSpawns
      let suppressed = group.turnId.flatMap { spawns.suppressedSessionIdsByTurn[$0] }
      let tracked = group.turnId.flatMap { spawns.trackedByTurnAndSession[$0] } ?? [:]
      // A turn line holds its tools: its chips come with the turn's end, not twice.
      let chips = group.toolsOnTurnLine
        ? []
        : ctoVisibleEntriesCache.chips(forGroupId: group.id, members: group.members, suppressedTrackedSessionIds: suppressed)
      VStack(alignment: .leading, spacing: 8) {
        if !chips.isEmpty {
          CtoToolChipsRow(chips: chips, accent: ctoLive?.look.ctoAccent ?? ADEColor.ctoAccent, onOpenRemote: onOpenRemoteSpawnedChat, trackedBySessionId: tracked)
        }
        ForEach(group.scoutAsks) { WorkScoutAskCard(item: $0) }
      }
    case .toolGroup(let group):
      timelineToolGroup(group, entryId: entry.id)
    case .changedFiles(let group):
      timelineChangedFiles(group, entryId: entry.id)
    case .proof(let artifacts):
      timelineProof(artifacts)
    case .turnEndMarker(let marker) where ctoLive != nil:
      // The CTO thread: no time or token line, only what changed.
      let spawns = ctoTurnTrackedSpawns
      let suppressed = spawns.suppressedSessionIdsByTurn[marker.turnId]
      let tracked = spawns.trackedByTurnAndSession[marker.turnId] ?? [:]
      let chips = ctoVisibleEntriesCache.chips(
        forTurnId: marker.turnId,
        members: turnToolActivity.completedByTurnId[marker.turnId]?.members ?? [],
        suppressedTrackedSessionIds: suppressed
      )
      if !chips.isEmpty {
        CtoToolChipsRow(chips: chips, accent: ctoLive?.look.ctoAccent ?? ADEColor.ctoAccent, onOpenRemote: onOpenRemoteSpawnedChat, trackedBySessionId: tracked)
      }
    case .turnEndMarker(let marker):
      WorkTurnEndMarkerView(
        marker: marker,
        work: marker.workSummaryInFold ? .none : turnWorkDisclosure(turnKey: marker.turnId),
        onToggleWork: { toggleTurnWork($0, turnKey: marker.turnId) },
        onToggleWorkItem: { toggleTurnWorkItem($0, turnKey: marker.turnId) },
        onOpenProof: { openProofDrawer(.turn(marker.proofArtifacts)) }
      )
    case .turnFold(let model):
      let activityKey = model.turnEndTurnId ?? model.turnId
      WorkTurnFoldRow(
        model: ctoLive != nil ? ctoFoldModel(model, activity: turnToolActivity.completedByTurnId[activityKey]) : model,
        work: model.isExpanded ? turnWorkDisclosure(turnKey: activityKey) : .none,
        onToggleWork: { toggleTurnWork($0, turnKey: activityKey) },
        onToggleWorkItem: { toggleTurnWorkItem($0, turnKey: activityKey) },
        onOpenProof: { openProofDrawer(.turn(ids: model.proofArtifactIds)) }
      ) {
        toggleCard(model.id, entryId: entry.id)
      }
    case .backgroundJob(let job):
      WorkBackgroundJobLineView(job: job)
    case .backgroundJobRun(let run):
      WorkBackgroundJobRunView(
        model: run,
        isExpanded: cardIsExpanded(run.id, entryId: entry.id),
        onToggle: { toggleCard(run.id, entryId: entry.id) }
      )
    case .scheduledWork(let snapshot):
      WorkScheduledWorkLineView(snapshot: snapshot)
    case .ctoNotes(let notes):
      CtoNotesLine(model: notes, accent: ctoLive?.look.ctoAccent ?? ADEColor.ctoAccent, live: ctoLive)
    case .ctoQuietRun(let run):
      CtoQuietRunLine(model: run)
    case .pendingQuestion(let question):
      // When offline, still render the card in a disabled (busy) state so the
      // transcript keeps its full context; the top-right gear icon already
      // communicates that the host is unreachable, so an extra "Reconnect to
      // respond" banner here would be redundant noise.
      WorkStructuredQuestionCard(
        question: question,
        occurrenceKey: timelineSnapshot.pendingInputQueue.occurrenceByItemId[question.id],
        busy: actionInFlight || !pendingInputAnswerable,
        onSelectOption: { option, freeform in
          await runSessionAction { () async -> Bool in
            await onRespondToQuestion(
              question.id,
              question.questionId,
              .string(option.value),
              freeform
            )
            return errorMessage == nil
          }
        },
        onSubmitAll: { answers, freeform in
          await runSessionAction { () async -> Bool in
            await onSubmitQuestionAnswers(question.id, answers, freeform)
            return errorMessage == nil
          }
        },
        onDecline: {
          await runSessionAction { () async -> Bool in
            await onDeclineQuestion(question.id)
            return errorMessage == nil
          }
        },
        onDismiss: timelineQuestionDismissHandler(question.id, dismissible: question.dismissible),
        onFreeformFocusChange: { focused in
          guard focused else { return }
          transcriptScroller.scrollRowIntoView(
            id: entry.id,
            forKeyboard: true,
            reason: "question-freeform-focus"
          )
        },
        fallbackProvider: chatSummaryContext.provider,
        applePlanMacName: SyncService.shared?.chatMachineName(sessionId: session.id),
        maxCardHeight: question.applePlanCard == nil
          ? workInlinePendingInputMaxHeight(transcriptViewportHeight: transcriptVisibleHeight)
          : max(240, transcriptVisibleHeight * 0.85),
        answerError: errorMessage,
        onRefreshApplePlan: applePlanRefreshHandler(question.id),
        onCloseApplePlan: cardCloseHandler(question.id),
        linearSignInChatId: session.id
      )
      .id("pending-question-\(pendingInputIdentity(.question(question)))")
    case .pendingPermission(let permission):
      WorkPermissionCard(
        permission: permission,
        busy: actionInFlight || !pendingInputAnswerable,
        onDecision: { decision in
          await runSessionAction {
            await onRespondToPermission(permission.id, decision)
          }
        }
      )
    case .pendingPlanApproval:
      EmptyView()
    case .pendingModelSelection(let request):
      WorkModelSelectionPendingCard(
        request: request,
        busy: actionInFlight || !pendingInputAnswerable,
        fastModeAllowed: chatSummaryContext.fastModeAllowed,
        commandScope: (isPersonalChat || modelPickerUsesPersonalScope) ? .personal : .project,
        personalMachineKey: personalMachineKey,
        catalogMachine: modelPickerMachine,
        catalogProject: (isPersonalChat || modelPickerUsesPersonalScope) ? nil : modelPickerCatalogProject,
        cloudCatalog: modelPickerCloudCatalog,
        restingCloudChatId: modelPickerCloudCatalog == nil ? nil : session.id,
        existingCloudChat: providerSignInIsAdeCloud || modelPickerCloudCatalog != nil,
        onConfirm: { selectionJSON in
          await runSessionAction {
            await onSubmitQuestionAnswers(
              request.id,
              ["selection": .string(selectionJSON)],
              nil
            )
          }
        },
        onCancel: {
          await runSessionAction {
            await onDeclineQuestion(request.id)
          }
        }
      )
      .id("pending-model-selection-\(request.id)")
    }
  }

  @ViewBuilder
  func timelineToolGroup(_ group: WorkToolGroupModel, entryId: String) -> some View {
    if !group.computerUseActions.isEmpty {
      WorkComputerUseRunView(
        actions: group.computerUseActions,
        compactAll: group.computerUseCompact
      )
      ForEach(group.scoutAsks) { WorkScoutAskCard(item: $0) }
    } else if !group.scoutAsks.isEmpty {
      // Scout asks draw as handoff rows; the cluster's other tools stay on
      // the turn line, or in its own panel when no turn line holds them.
      VStack(alignment: .leading, spacing: 4) {
        ForEach(group.scoutAsks) { WorkScoutAskCard(item: $0) }
        if !group.toolsOnTurnLine { toolCallsPanel(group, entryId: entryId) }
      }
    } else {
      toolCallsPanel(group, entryId: entryId)
    }
  }

  @ViewBuilder
  private func toolCallsPanel(_ group: WorkToolGroupModel, entryId: String) -> some View {
    WorkToolCallsPanelView(
      group: group,
      isExpanded: cardIsExpanded(group.id, entryId: entryId),
      onToggle: { toggleCard(group.id, entryId: entryId) },
      expandedMemberIds: cardExpansion.expandedIds,
      onToggleMember: { memberId in toggleNestedCard(memberId) },
      onRunInBackground: onBackgroundCommand
    )
  }

  @ViewBuilder
  func timelineChangedFiles(_ group: WorkChangedFilesGroupModel, entryId: String) -> some View {
    WorkChangedFilesPanelView(
      group: group,
      isExpanded: cardIsExpanded(group.id, entryId: entryId),
      onToggle: { toggleCard(group.id, entryId: entryId) },
      expandedFileIds: cardExpansion.expandedIds,
      onToggleFile: { fileId in toggleNestedCard(fileId) },
      onUndo: nil
    )
  }

  @ViewBuilder
  func timelineToolCard(_ toolCard: WorkToolCardModel, entryId: String) -> some View {
    WorkToolCardView(
      toolCard: toolCard,
      isExpanded: cardIsExpanded(toolCard.id, entryId: entryId),
      onToggle: { toggleCard(toolCard.id, entryId: entryId) },
      onOpenFile: { path in
        Task { await onOpenFile(path) }
      },
      onOpenPr: { prNumber in
        Task { await onOpenPr(prNumber) }
      },
      onRunInBackground: onBackgroundCommand,
      teamBoardSessionId: toolCard.id == timelineSnapshot.firstTeamStartToolCardId && workTeamBoardServed(sessionId: session.id)
        ? session.id
        : nil
    )
    .equatable()
  }

  @ViewBuilder
  func timelineEventCard(_ card: WorkEventCardModel, entryId: String) -> some View {
    if card.kind == "reasoning" {
      WorkReasoningCard(
        card: card,
        isLive: isReasoningLive(card),
        isExpanded: cardIsExpanded(card.id, entryId: entryId),
        onToggle: { toggleCard(card.id, entryId: entryId) }
      )
    } else if card.kind == "plan" {
      WorkProposedPlanCard(
        card: card,
        // A plan being written is the one thing the reader is watching, so it
        // stays open for its own turn and folds to `Plan · 4/7` after.
        isExpanded: cardIsExpanded(card.id, entryId: entryId, keepsOpenWhileLive: true),
        onToggle: { toggleCard(card.id, entryId: entryId, keepsOpenWhileLive: true) }
      )
    } else if card.kind == "taskList" {
      WorkTaskListCard(
        card: card,
        isExpanded: cardIsExpanded(card.id, entryId: entryId),
        onToggle: { toggleCard(card.id, entryId: entryId) }
      )
    } else if card.kind == "question", let info = card.questionModel?.applePlanCard?.asksWhere, let resolution = nonEmptyTrimmed(card.resolution) {
      WorkDevicePickReceipt(info: info, resolution: resolution.lowercased(), sessionId: session.id, canChange: providerSignInAllowed)
    } else if card.kind == "question" {
      WorkResolvedQuestionCard(card: card, fallbackProvider: chatSummaryContext.provider)
    } else if card.kind == "planApproval" {
      WorkResolvedPlanCard(card: card, fallbackProvider: chatSummaryContext.provider)
    } else if card.kind == "approval" {
      WorkResolvedApprovalChip(card: card, fallbackProvider: chatSummaryContext.provider)
    } else if card.kind == "autoApproval", let review = card.autoReview {
      WorkAutoReviewRow(
        review: review,
        approveEnabled: pendingInputAnswerable,
        onApproveAnyway: { itemId in
          await runSessionAction {
            await onApproveRequest(itemId, .accept, nil)
          }
        }
      )
    } else if card.kind == "codexRecovery" {
      WorkTurnHealthCardView(
        card: card,
        sessionId: card.recoverySessionId ?? session.id,
        enabled: isLive,
        hostTurnId: chatSummaryContext.currentTurnId,
        hostProvider: chatSummaryContext.provider,
        // The chat's own model, when the card is about this chat's provider
        // (a subagent's mirrored card names its provider instead).
        modelLabel: workTurnHealthModelLabel(card: card, chat: chatSummaryContext, sessionId: session.id),
        onRecover: onRecoverCodexTurn
      )
    } else if card.kind == "modelHandoff", card.metadata.count == 2 {
      WorkModelHandoffDivider(
        fromProvider: card.metadata[0],
        toProvider: card.metadata[1],
        // The card title doubles as the divider's accessibility label.
        accessibilityLabel: card.title
      )
    } else if card.kind == "ctoFresh" {
      CtoFreshContextDivider()
    } else if card.kind == "ctoLearned", let learned = card.ctoLearned {
      CtoNotesLine(model: CtoNotesModel(learned: [learned]), accent: ctoLive?.look.ctoAccent ?? ADEColor.accent, live: ctoLive)
    } else if card.kind == "resetCredit" {
      WorkResetCreditNoticeView(card: card, sessionId: session.id)
    } else if card.kind == "rootFullAccess" {
      WorkRootFullAccessNoticeView(card: card, sessionId: session.id)
    } else if card.kind == "turnDiagnostics" {
      WorkTurnDiagnosticsDisclosureView(
        card: card,
        isExpanded: cardIsExpanded(card.id, entryId: entryId),
        onToggle: { toggleCard(card.id, entryId: entryId) }
      )
    } else if card.kind == "error" {
      WorkTurnErrorBlockView(
        card: card,
        provider: chatSummaryContext.provider,
        fallbackModelLabel: nil,
        detailsExpanded: cardIsExpanded(card.id, entryId: entryId),
        onToggleDetails: { toggleCard(card.id, entryId: entryId) },
        retryDisabled: isRetiredCursorChat || !canSend || isStreamingTurn || sendingSnapshot,
        onRetry: !isRetiredCursorChat && hasRetryableUserPrompt(forTurnId: card.turnId) ? { retryFailedTurn(turnId: card.turnId, allowFallback: false) } : nil,
        onSwitchModel: openModelPicker == nil ? nil : {
          if card.freeModelRefusal == .modelDayOver {
            modelPickerRequest = ModelPickerRequest(preferNonFreeDefault: true)
          } else {
            openModelPicker?()
          }
        },
        onPickProvider: openModelPicker == nil || chatSummaryContext.isSideChat ? nil : { provider in
          modelPickerRequest = ModelPickerRequest(provider: provider)
        },
        freeModelVersion: (providerSignInHost as? MachineConnection)?.hostAppVersion
          ?? (providerSignInHost as? SyncService).flatMap { sync in
            sync.workspaceMachineKey.flatMap { sync.hostAppVersionByMachineKey[$0] }
          },
        onSelectFreeModel: isRetiredCursorChat || sponsoredChatFreeModels == nil ? nil : { id in
          guard !modelUpdateInFlight else { return }
          modelUpdateInFlight = true
          Task { @MainActor in
            defer { modelUpdateInFlight = false }
            _ = await onSelectModel(id, "opencode")
          }
        },
        onTurnAdsOn: isRetiredCursorChat || !freeModelAdsNeedYes ? nil : {
          turnFreeModelAdsOn(then: hasRetryableUserPrompt(forTurnId: card.turnId) ? { retryFailedTurn(turnId: card.turnId, allowFallback: false) } : nil)
        },
        onUseZen: openModelPicker == nil || !freeModelAdsNeedYes ? nil : { useOpenCodeZen() },
        onSignIn: isAccountSignedIn ? nil : { accountSignInSheetPresented = true }
      )
      .equatable()
    } else {
      WorkEventCardView(
        card: card,
        onOpenFile: { path in Task { await onOpenFile(path) } },
        onOpenPr: { number in Task { await onOpenPr(number) } },
        onCompact: isRetiredCursorChat ? nil : { Task {
          if await onSend("/compact", [], .queue) {
            errorMessage = nil
          } else if errorMessage == nil {
            errorMessage = "Couldn’t start compacting. Try again."
          }
        } },
        onSwitchModel: openModelPicker
      )
      .equatable()
    }
  }

  /// Reasoning is "live" when the session is streaming AND this is the most
  /// recent reasoning entry in the transcript. Everything older collapses.
  func isReasoningLive(_ card: WorkEventCardModel) -> Bool {
    guard frame?.isReasoningLive == true else { return false }
    return card.id == frame?.latestReasoningCardId
  }

  /// Proof filed mid-turn, as one quiet count line (desktop's inline
  /// `ChatProofCount`). The pictures live on the rows that filed them and in
  /// the drawer, which the line opens narrowed to these records.
  func timelineProof(_ artifacts: [ComputerUseArtifactSummary]) -> some View {
    HStack(spacing: 0) {
      WorkProofCountLink(count: artifacts.count, onOpen: { openProofDrawer(.turn(artifacts)) })
      Spacer(minLength: 0)
    }
    // The link keeps a 44pt tap target; drawn on its own row that target
    // plus the thread's row gap left the line ~60pt under the turn's meta
    // line, reading as orphaned. Let the target overlap the gap instead.
    .padding(.vertical, -16)
  }

  /// Opens the proof drawer, narrowed to `focus` when a thread link names the
  /// records it counted. Dismissing the drawer clears the focus.
  func openProofDrawer(_ focus: WorkProofDrawerFocus? = nil) {
    proofDrawerFocus = focus
    artifactDrawerPresented = true
  }
}

/// `3 files changed +12 −4` for a turn's files row.
func workTurnFileStat(_ files: WorkChangedFilesGroupModel?) -> (count: Int, additions: Int, deletions: Int)? {
  guard let files, !files.files.isEmpty else { return nil }
  return (
    files.files.count,
    files.files.reduce(0) { $0 + $1.additions },
    files.files.reduce(0) { $0 + $1.deletions }
  )
}

struct WorkTurnToolActivityIndex: Equatable {
  let completedByTurnId: [String: WorkToolGroupModel]
  let completedFilesByTurnId: [String: WorkChangedFilesGroupModel]
  /// Timeline row ids (`.toolGroup` / `.changedFiles`) flushed into a
  /// turn-end sheet. Presentation hides those exact rows, never a global
  /// member-id or path set that would also swallow an orphan cluster.
  let claimedInlineGroupIds: Set<String>
  /// Row ids of the tool rows after the last turn end: the running turn's,
  /// hidden while the chat streams (the working indicator lists them).
  var activeInlineGroupIds: Set<String> = []
  let active: WorkToolGroupModel?

  static let empty = WorkTurnToolActivityIndex(
    completedByTurnId: [:],
    completedFilesByTurnId: [:],
    claimedInlineGroupIds: [],
    active: nil
  )
}

enum WorkToolActivitySheetSelection: Identifiable, Equatable {
  case active
  case completed(String)

  var id: String {
    switch self {
    case .active:
      return "active"
    case .completed(let turnId):
      return "completed:\(turnId)"
    }
  }
}

func workTurnToolActivityIndex(
  from entries: [WorkTimelineEntry], leadTurns: WorkLeadTurns? = nil
) -> WorkTurnToolActivityIndex {
  // A check cut off before done has no end sheet. Never carry its steps
  // into the next live check or the next completed turn.
  func hasActivityDestination(_ entry: WorkTimelineEntry) -> Bool {
    guard let leadTurns, let id = normalizedWorkTurnId(entry.turnId) else { return true }
    return id == leadTurns.liveCandidate || leadTurns.ended.contains(id)
  }

  var completed: [String: WorkToolGroupModel] = [:]
  var completedFiles: [String: WorkChangedFilesGroupModel] = [:]
  var claimedInlineGroupIds = Set<String>()
  var pendingMembers: [WorkToolGroupMember] = []
  var pendingFiles: [WorkChangedFileEntry] = []
  var pendingGroupIds: [String] = []
  var currentUserTurnId: String?

  func mergedGroup(id: String, members: [WorkToolGroupMember]) -> WorkToolGroupModel? {
    var seen = Set<String>()
    let unique = members.filter { seen.insert($0.id).inserted }
    guard !unique.isEmpty else { return nil }
    return WorkToolGroupModel(id: id, members: unique)
  }

  func mergedFiles(id: String, files: [WorkChangedFileEntry]) -> WorkChangedFilesGroupModel? {
    var byPath: [String: WorkChangedFileEntry] = [:]
    var order: [String] = []
    for file in files {
      if let existing = byPath[file.path] {
        let richerDiff = file.diff.count > existing.diff.count ? file.diff : existing.diff
        let status: WorkToolCardStatus = (file.status == .running || existing.status == .running)
          ? .running
          : file.status
        byPath[file.path] = WorkChangedFileEntry(
          id: existing.id,
          path: existing.path,
          kind: file.kind,
          additions: existing.additions + file.additions,
          deletions: existing.deletions + file.deletions,
          diff: richerDiff,
          status: status
        )
      } else {
        order.append(file.path)
        byPath[file.path] = file
      }
    }
    let unique = order.compactMap { byPath[$0] }
    guard !unique.isEmpty else { return nil }
    return WorkChangedFilesGroupModel(id: id, files: unique)
  }

  func clearPending() {
    pendingMembers.removeAll(keepingCapacity: true)
    pendingFiles.removeAll(keepingCapacity: true)
    pendingGroupIds.removeAll(keepingCapacity: true)
  }

  for entry in entries {
    switch entry.payload {
    case .message(let message) where message.role.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == "user":
      let turnId = message.turnId?.trimmingCharacters(in: .whitespacesAndNewlines)
      let normalizedTurnId = turnId.flatMap { $0.isEmpty ? nil : $0 }
      let steerId = message.steerId?.trimmingCharacters(in: .whitespacesAndNewlines)
      let isFollowUp = steerId?.isEmpty == false
      if normalizedTurnId != currentUserTurnId || (normalizedTurnId == nil && !isFollowUp) {
        clearPending()
      }
      currentUserTurnId = normalizedTurnId
    case .toolGroup(let group):
      guard hasActivityDestination(entry) else { continue }
      pendingMembers.append(contentsOf: group.members)
      pendingGroupIds.append(entry.id)
    case .changedFiles(let group):
      guard hasActivityDestination(entry) else { continue }
      pendingFiles.append(contentsOf: group.files)
      pendingGroupIds.append(entry.id)
    case .turnEndMarker(let marker):
      if let group = mergedGroup(id: "turn-activity:\(marker.turnId)", members: pendingMembers) {
        completed[marker.turnId] = group
      }
      if let files = mergedFiles(id: "turn-files:\(marker.turnId)", files: pendingFiles) {
        completedFiles[marker.turnId] = files
      }
      claimedInlineGroupIds.formUnion(pendingGroupIds)
      clearPending()
      currentUserTurnId = nil
    default:
      continue
    }
  }

  return WorkTurnToolActivityIndex(
    completedByTurnId: completed,
    completedFilesByTurnId: completedFiles,
    claimedInlineGroupIds: claimedInlineGroupIds,
    activeInlineGroupIds: Set(pendingGroupIds),
    active: mergedGroup(id: "turn-activity:active", members: pendingMembers)
  )
}

struct WorkAssistantMarkdownBlockRow: View, Equatable {
  let model: WorkAssistantMarkdownBlockRenderModel
  let onCopyMessage: () -> Void
  let onOpenFullOutput: () -> Void
  var onTapReplyTo: (@MainActor (String) -> Void)? = nil
  /// The CTO thread: picks the person's reaction on this answer. Nil elsewhere.
  @Environment(\.workAssistantReactions) private var assistantReactions
  @Environment(\.workReplyJump) private var replyJump

  /// The closures are excluded on purpose: they are rebuilt on every parent
  /// body pass and never change what is drawn.
  static func == (lhs: WorkAssistantMarkdownBlockRow, rhs: WorkAssistantMarkdownBlockRow) -> Bool {
    lhs.model == rhs.model
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 4) {
      if let replyTo = model.replyTo {
        WorkReplyToIndicatorView(replyTo: replyTo) {
          if let onTapReplyTo {
            onTapReplyTo(replyTo.targetKey)
          } else {
            replyJump?.jump(replyTo.targetKey)
          }
        }
      }
      WorkMarkdownBlockView(
        block: model.block,
        isStreamingTail: model.isStreamingTail,
        isMessageStreaming: model.isMessageStreaming
      )
      .environment(\.workSceneMessageId, model.messageId)
      .frame(maxWidth: .infinity, alignment: .leading)
      .workAssistantMessageContextMenu(
        messageId: model.messageId,
        block: model.block,
        onCopy: onCopyMessage,
        onOpenFullOutput: onOpenFullOutput,
        linkTexts: model.block.kind.inlineTexts,
        reaction: model.reaction,
        onReact: assistantReactions?.picker(for: model.reaction)
      )
      .workAssistantReactionFooter(model.reaction, onReact: assistantReactions?.picker(for: model.reaction))
    }
    .frame(maxWidth: .infinity, alignment: .leading)
    .accessibilityElement(children: .contain)
    .adeInspectable(
      "Work.Chat.MessageBubble.Assistant.Block",
      metadata: [
        "messageId": model.messageId,
        "turnId": model.turnId ?? "",
        "itemId": model.itemId ?? "",
        "blockId": model.block.id
      ]
    )
  }
}

struct WorkAssistantMonospacedRow: View, Equatable {
  let model: WorkAssistantMonospacedRenderModel
  let onCopyMessage: () -> Void
  let onOpenFullOutput: () -> Void
  var onTapReplyTo: (@MainActor (String) -> Void)? = nil
  /// The CTO thread: picks the person's reaction on this answer. Nil elsewhere.
  @Environment(\.workAssistantReactions) private var assistantReactions
  @Environment(\.workReplyJump) private var replyJump

  /// The closures are excluded on purpose: they are rebuilt on every parent
  /// body pass and never change what is drawn.
  static func == (lhs: WorkAssistantMonospacedRow, rhs: WorkAssistantMonospacedRow) -> Bool {
    lhs.model == rhs.model
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 4) {
      if let replyTo = model.replyTo {
        WorkReplyToIndicatorView(replyTo: replyTo) {
          if let onTapReplyTo {
            onTapReplyTo(replyTo.targetKey)
          } else {
            replyJump?.jump(replyTo.targetKey)
          }
        }
      }
      WorkAssistantMonospacedPreview(text: model.text)
        .accessibilityLabel(model.accessibilityLabel)
        .workAssistantMessageContextMenu(
          messageId: model.messageId,
          onCopy: onCopyMessage,
          onOpenFullOutput: onOpenFullOutput,
          reaction: model.reaction,
          onReact: assistantReactions?.picker(for: model.reaction)
        )
        .workAssistantReactionFooter(model.reaction, onReact: assistantReactions?.picker(for: model.reaction))
    }
    .frame(maxWidth: .infinity, alignment: .leading)
    .accessibilityElement(children: .contain)
    .adeInspectable(
      "Work.Chat.MessageBubble.Assistant.Monospace",
      metadata: [
        "messageId": model.messageId,
        "turnId": model.turnId ?? "",
        "itemId": model.itemId ?? ""
      ]
    )
  }
}

// MARK: - Consolidated pending-input strip

private struct WorkPendingSectionHeader: View {
  struct Choice: Identifiable {
    let id: String
    let subagentName: String?
    var asker: String { subagentName ?? "Main agent" }
    let provider: String
    let summary: String
  }

  let section: WorkPendingSection
  let choices: [Choice]
  let index: Int
  let expanded: Bool
  let select: (String) -> Void
  let minimize: () -> Void
  let approvalCount: Int
  let disabled: Bool
  let acceptAll: () -> Void

  private var current: Choice { choices[index] }
  private var position: String { "\(index + 1) of \(choices.count)" }
  private var tint: Color { section == .blocking ? ADEColor.accent : ADEColor.textSecondary }

  var body: some View {
    Group {
      if !expanded {
        collapsed
      } else if choices.count == 1 && current.subagentName == nil && approvalCount == 0 {
        Button(action: minimize) {
          Image(systemName: "chevron.compact.down")
            .font(.body.weight(.semibold))
            .foregroundStyle(ADEColor.textPrimary)
            .frame(width: 50, height: 20)
            .workChatGlass(in: Capsule())
            .contentShape(Rectangle().inset(by: -8))
        }
        .accessibilityLabel("Minimize \(section.title)")
      } else {
        HStack(spacing: 0) {
          Text(section.title)
            .foregroundStyle(tint)
            .minimumScaleFactor(0.6)
            .layoutPriority(1)
          if choices.count > 1 {
            step(-1)
            picker
            step(1)
          } else {
            Text(current.asker)
              .foregroundStyle(ADEColor.textSecondary)
              .padding(.leading, 8)
              .frame(maxWidth: .infinity, alignment: .leading)
          }
          if approvalCount > 0 {
            Button(action: acceptAll) {
              Text("Accept all")
                .foregroundStyle(ADEColor.accent)
                .minimumScaleFactor(0.6)
                .frame(minHeight: 36)
                .contentShape(Rectangle())
            }
            .layoutPriority(1)
            .disabled(disabled)
            .accessibilityLabel("Accept all \(approvalCount) eligible requests once")
            .accessibilityHint("Lasting permission is a separate choice.")
          }
          Button(action: minimize) {
            chevron("chevron.down")
          }
          .accessibilityLabel("Minimize \(section.title)")
        }
        .padding(.leading, 12)
        .workChatGlass(in: Capsule())
      }
    }
    .buttonStyle(.plain)
    .font(.caption.weight(.semibold))
    .lineLimit(1)
    .truncationMode(.tail)
  }

  private var collapsed: some View {
    Button { select(current.id) } label: {
      HStack(spacing: 6) {
        WorkProviderBareLogo(
          provider: current.provider, fallbackSymbol: providerIcon(current.provider),
          tint: ADEColor.providerChatAccent(for: current.provider), size: 15
        )
        if section == .blocking {
          Text(section.title).foregroundStyle(tint).layoutPriority(1)
        }
        if section == .blocking || choices.count > 1 {
          Text("\(choices.count)")
            .monospacedDigit()
            .foregroundStyle(tint)
            .padding(.horizontal, 6)
            .padding(.vertical, 2)
            .background(tint.opacity(0.14), in: Capsule())
            .layoutPriority(1)
        }
        Text(current.summary)
          .foregroundStyle(ADEColor.textSecondary)
          .frame(maxWidth: .infinity, alignment: .leading)
        chevron("chevron.up")
      }
      .padding(.leading, 12)
      .background(ADEColor.surfaceBackground.opacity(0.7), in: Capsule())
      .workChatGlass(in: Capsule())
      .overlay(Capsule().stroke(tint.opacity(0.35), lineWidth: 1))
      .contentShape(Rectangle())
    }
    .accessibilityLabel("\(section.title), \(position), \(current.asker). \(current.summary)")
    .accessibilityHint("Expand to answer.")
  }

  private func chevron(_ symbol: String) -> some View {
    Image(systemName: symbol)
      .font(.caption2.weight(.bold))
      .foregroundStyle(ADEColor.textSecondary)
      .frame(width: 32, height: 36)
      .contentShape(Rectangle())
  }

  private func step(_ delta: Int) -> some View {
    Button {
      select(choices[(index + delta + choices.count) % choices.count].id)
    } label: {
      chevron(delta < 0 ? "chevron.backward" : "chevron.forward")
    }
    .accessibilityLabel(delta < 0 ? "Previous request" : "Next request")
  }

  private var picker: some View {
    Menu {
      ForEach(choices) { choice in
        Button { select(choice.id) } label: {
          let title = "\(choice.asker) — \(choice.summary)"
          if choice.id == current.id {
            Label(title, systemImage: "checkmark")
          } else {
            Text(title)
          }
        }
      }
    } label: {
      HStack(spacing: 3) {
        ViewThatFits(in: .horizontal) {
          Text("\(position) · \(current.asker)").fixedSize()
          Text(position).fixedSize()
          Text("\(index + 1)/\(choices.count)").minimumScaleFactor(0.75)
        }
        Image(systemName: "chevron.up.chevron.down").font(.caption2)
      }
      .monospacedDigit()
      .foregroundStyle(ADEColor.textPrimary)
      .frame(minWidth: 32, maxWidth: .infinity, minHeight: 36)
      .contentShape(Rectangle())
    }
    .accessibilityLabel("Choose request, \(position), \(current.asker)")
  }
}

extension WorkChatSessionView {
  @ViewBuilder
  var consolidatedPendingStripSection: some View {
    if !pendingInputs.isEmpty {
      WorkPendingInputStrip(
        pendingInputs: pendingInputs, pendingStrip: $pendingStrip, pendingDrafts: pendingDrafts,
        identity: pendingInputIdentity, occurrence: { timelineSnapshot.pendingInputQueue.occurrenceByItemId[$0] },
        sessionId: session.id, provider: chatSummaryContext.provider,
        busy: actionInFlight || !pendingInputAnswerable, maxHeight: pendingInputMaxHeight,
        machineName: SyncService.shared?.chatMachineName(sessionId: session.id), errorMessage: errorMessage,
        respond: respondToStrip, agentCardAnswerHandler: agentCardAnswerHandler,
        applePlanRefreshHandler: applePlanRefreshHandler, cardCloseHandler: cardCloseHandler,
        openChildSession: actions.onOpenChildSession, canAct: providerSignInAllowed,
        subagentName: { timelineSnapshot.pendingInputQueue.subagentByItemId[$0]?.name },
        acceptTargets: bulkAcceptPlan?.displayed ?? [], acceptAll: startAcceptAllPendingInputs,
        dismissQuestion: pendingQuestionDismissHandler,
        implementPlan: onImplementPlanInNewChat == nil ? nil : startPlanHandoffFromCard,
        fastModeAllowed: chatSummaryContext.fastModeAllowed,
        commandScope: (isPersonalChat || modelPickerUsesPersonalScope) ? .personal : .project,
        personalMachineKey: personalMachineKey, catalogMachine: modelPickerMachine,
        catalogProject: (isPersonalChat || modelPickerUsesPersonalScope) ? nil : modelPickerCatalogProject,
        cloudCatalog: modelPickerCloudCatalog,
        existingCloudChat: providerSignInIsAdeCloud || modelPickerCloudCatalog != nil
      )
    } else if let timedOutPendingInput {
      timedOutPendingInputStrip(timedOutPendingInput)
        .id("timed-out-strip-\(timedOutPendingInput.occurrence)")
    }
  }

  private func respondToStrip(_ id: String, _ response: WorkPendingInputStrip.Response) async -> Bool {
    await dispatchPendingInputAnswer(itemId: id) {
      switch response {
      case .approval(let decision, let feedback): await onApproveRequest(id, decision, feedback)
      case .permission(let decision): await onRespondToPermission(id, decision)
      case .option(let questionId, let value, let text):
        await onRespondToQuestion(id, questionId, .string(value), text)
      case .answers(let answers, let text): await onSubmitQuestionAnswers(id, answers, text)
      case .decline: await onDeclineQuestion(id)
      }
    }
  }

  private struct TimedOutPendingInput {
    let occurrence: String
    let itemId: String
    let card: WorkAgentCardModel
    let prose: String?
  }

  /// The newest card whose agent stopped waiting, until the person closes it
  /// here or the host's next turn or question supersedes it.
  private var timedOutPendingInput: TimedOutPendingInput? {
    let queue = timelineSnapshot.pendingInputQueue
    for item in queue.timedOut.reversed() {
      guard let occurrence = queue.occurrenceByItemId[item.itemId],
            !WorkTimedOutCards.shared.isClosed(occurrence) else { continue }
      switch item {
      case .approval(let model):
        if let card = model.agentCard {
          return TimedOutPendingInput(occurrence: occurrence, itemId: model.id, card: card, prose: model.description)
        }
      case .permission(let model):
        if let card = model.agentCard {
          return TimedOutPendingInput(occurrence: occurrence, itemId: model.id, card: card, prose: model.detail ?? model.description)
        }
      case .question, .planApproval, .modelSelection, .sessionCard:
        continue
      }
    }
    return nil
  }

  private func timedOutPendingInputStrip(_ item: TimedOutPendingInput) -> some View {
    let subagentName = timelineSnapshot.pendingInputQueue.subagentByItemId[item.itemId]?.name
    return WorkPendingInputHeightBoundedCard(maxHeight: pendingInputMaxHeight) {
      WorkAgentCardStrip(
        itemId: item.itemId,
        sessionId: session.id,
        card: item.card,
        prose: item.prose,
        subagentName: subagentName,
        busy: false,
        fallbackProvider: chatSummaryContext.provider,
        timedOut: WorkAgentCardStrip.TimedOutActions(
          retry: { askToRetry(item, subagentName: subagentName) },
          dismiss: { WorkTimedOutCards.shared.close(item.occurrence) }
        )
      ) { _ in }
    }
  }

  /// "Ask to retry": the person's own short message, into the running turn when
  /// the agent takes one. A message that did not go out brings the card back.
  private func askToRetry(_ item: TimedOutPendingInput, subagentName: String?) {
    let text = workAskToRetryMessage(card: item.card, subagentName: subagentName)
    let mode: WorkActiveSendMode = stagedSteerCapability.modes.contains(.inline) ? .inline : .queue
    let gate = crossMachineSendGate
    WorkTimedOutCards.shared.close(item.occurrence)
    Task { @MainActor in
      if let gate, !(await gate(text)) {
        WorkTimedOutCards.shared.reopen(item.occurrence)
        return
      }
      if !(await onSend(text, [], mode)) {
        WorkTimedOutCards.shared.reopen(item.occurrence)
      }
    }
  }

  /// The Dismiss handler for a question card in the timeline, or nil when the
  /// host did not mark it dismissible or no dismiss action is wired. Built here
  /// rather than as a `cond ? { … } : nil` argument: a multi-statement async
  /// closure inside a ternary, inside a large builder body, is exactly the
  /// expression the type checker gives up on ("failed to produce diagnostic").
  private func timelineQuestionDismissHandler(
    _ questionId: String,
    dismissible: Bool
  ) -> (@MainActor () async -> Bool)? {
    guard dismissible, let dismiss = onDismissQuestion else { return nil }
    return {
      await runSessionAction { () async -> Bool in
        await dismiss(questionId)
        return errorMessage == nil
      }
    }
  }

  /// The Apple plan card's Refresh options after its choices expired: close
  /// the open request (the host takes no message while it is open), then ask
  /// the chat for fresh choices. Desktop twin: `RefreshPlan` in `ApplePlanCard.tsx`.
  /// Nil when this screen cannot steer: the card then shows only Dismiss.
  private func applePlanRefreshHandler(_ itemId: String) -> (@MainActor (WorkApplePlanCardModel) async -> Bool)? {
    guard let onSteerPlainText else { return nil }
    return { card in
      guard await dispatchPendingInputAnswer(itemId: itemId, { await onDeclineQuestion(itemId) }) else { return false }
      return await onSteerPlainText(WorkApplePlanWords.refreshRequest(card))
    }
  }

  /// An agent card's answer that carries a picked choice or a Deny's typed
  /// reason (`chat.respondToInput`, the same wire as a question's answers).
  /// Nil when this screen cannot send one; the strip then offers only the
  /// plain decisions.
  private func agentCardAnswerHandler(
    _ itemId: String
  ) -> (@MainActor (AgentChatApprovalDecision, [String: AgentChatInputAnswerValue]?, String?) async -> Void)? {
    guard let respond = onAnswerAgentCard else { return nil }
    return { decision, answers, note in
      await dispatchPendingInputAnswer(itemId: itemId) {
        await respond(itemId, decision, answers, note)
      }
    }
  }

  /// Closes a card with no answer (`cancel`): the agent waits, and nothing was refused.
  private func cardCloseHandler(_ itemId: String) -> (@MainActor () async -> Bool)? {
    guard let respond = onAnswerAgentCard else { return nil }
    return {
      await dispatchPendingInputAnswer(itemId: itemId) {
        await respond(itemId, .cancel, nil, nil)
      }
    }
  }

  /// Same as above for the consolidated pending-input strip, where the answer
  /// goes through the optimistic dispatch path.
  private func pendingQuestionDismissHandler(
    _ itemId: String,
    dismissible: Bool
  ) -> (@MainActor () async -> Bool)? {
    guard dismissible, let dismiss = onDismissQuestion else { return nil }
    return {
      await dispatchPendingInputAnswer(itemId: itemId) {
        await dismiss(itemId)
      }
    }
  }

  /// The plan card's "Implement in a new chat": one handoff, run as this card's
  /// own action so the optimistic answer, the error line and the action-in-flight
  /// lock behave exactly as they do for Approve.
  private func startPlanHandoffFromCard(itemId: String) {
    guard let handler = onImplementPlanInNewChat else { return }
    Task<Void, Never> { @MainActor in
      _ = await dispatchPendingInputAnswer(itemId: itemId) {
        await handler(itemId)
      }
    }
  }
}

/// Chats and terminals share the entire inline strip. The owner supplies
/// occurrence identity, transport and any host-specific actions.
struct WorkPendingInputStrip: View {
  enum Response {
    case approval(AgentChatApprovalDecision, String?)
    case permission(AgentChatApprovalDecision)
    case option(String, String, String?)
    case answers([String: AgentChatInputAnswerValue], String?)
    case decline
  }

  typealias AgentAnswer = @MainActor (AgentChatApprovalDecision, [String: AgentChatInputAnswerValue]?, String?) async -> Void
  typealias RefreshPlan = @MainActor (WorkApplePlanCardModel) async -> Bool
  typealias Close = @MainActor () async -> Bool

  let pendingInputs: [WorkPendingInputItem]
  @Binding var pendingStrip: WorkPendingStripState
  let pendingDrafts: WorkPendingDrafts
  let identity: (WorkPendingInputItem) -> String
  let occurrence: (String) -> String?
  let sessionId: String
  let provider: String
  let busy: Bool
  let maxHeight: CGFloat
  let machineName: String?
  let errorMessage: String?
  let respond: @MainActor (String, Response) async -> Bool
  let agentCardAnswerHandler: (String) -> AgentAnswer?
  let applePlanRefreshHandler: (String) -> RefreshPlan?
  let cardCloseHandler: (String) -> Close?
  let openChildSession: (@MainActor (String) -> Void)?
  let canAct: Bool
  var subagentName: (String) -> String? = { _ in nil }
  var acceptTargets: [WorkBulkAcceptTarget] = []
  var acceptAll: ([WorkBulkAcceptTarget]) -> Void = { _ in }
  var dismissQuestion: (String, Bool) -> Close? = { _, _ in nil }
  var implementPlan: ((String) -> Void)?
  var fastModeAllowed = true
  var commandScope: WorkModelPickerScope = .project
  var personalMachineKey: String?
  var catalogMachine: WorkFreeModelsMachine = .automatic
  var catalogProject: SyncCatalogProject?
  var cloudCatalog: CloudModelCatalog?
  var existingCloudChat = false

  private var pendingSections: WorkPendingSections {
    WorkPendingSections(pendingInputs, identity: identity)
  }

  /// Keep the optional card mounted when a blocker arrives while typing.
  var body: some View {
    let queue = pendingSections
    let state = pendingStrip.resolved(for: queue)
    VStack(spacing: 8) {
      pendingSection(.optional, queue: queue, state: state)
      pendingSection(.blocking, queue: queue, state: state)
    }
    .id(ObjectIdentifier(pendingDrafts))
  }

  @ViewBuilder
  private func pendingSection(
    _ section: WorkPendingSection, queue: WorkPendingSections, state: WorkPendingStripState
  ) -> some View {
    if let id = state.selected[section], let index = queue[section].firstIndex(of: id) {
      let items = pendingInputs.filter { $0.blocksComposer == (section == .blocking) }
      let expanded = state.expanded == section
      // Capture what this button actually offered. A later arrival must
      // never join the batch between rendering, tapping and dispatch.
      let targets = expanded && state.showsAcceptAll(head: queue.head, eligible: true)
        ? acceptTargets : []
      let choices = items.map { item in
        WorkPendingSectionHeader.Choice(
          id: identity(item),
          subagentName: subagentName(item.itemId),
          provider: workPendingInputProvider(item) ?? provider,
          summary: workPendingInputCollapsedSummary(item)
        )
      }
      VStack(spacing: 4) {
        WorkPendingSectionHeader(
          section: section, choices: choices, index: index, expanded: expanded,
          select: { requested in
            let current = pendingSections
            guard current[section].contains(requested) else { return }
            var next = pendingStrip.resolved(for: current)
            next.show(section, id: requested)
            pendingStrip = next
          },
          minimize: { pendingStrip.minimize() },
          approvalCount: targets.count,
          disabled: busy,
          acceptAll: { acceptAll(targets) }
        )
        if expanded {
          consolidatedPendingInputBody(items[index])
            .id("pending-strip-\(id)")
        }
      }
    }
  }

  @ViewBuilder
  private func consolidatedPendingInputBody(_ item: WorkPendingInputItem) -> some View {
    // The question card budgets itself (its footer has to stay pinned outside
    // the scroll region); every other kind is capped by the shared wrapper.
    if case .question = item {
      pendingInputCard(item)
    } else {
      WorkPendingInputHeightBoundedCard(maxHeight: maxHeight) {
        pendingInputCard(item)
      }
    }
  }

  @ViewBuilder
  private func pendingInputCard(_ item: WorkPendingInputItem) -> some View {
    let id = item.itemId
    let key = identity(item)
    let occurrenceKey = occurrence(id)
    let draft = occurrenceKey.map { pendingDrafts.entry(for: $0) }
    switch item {
    case .planApproval(let model):
      WorkPlanComposerStrip(
        plan: model, draft: draft, busy: busy, fallbackProvider: provider,
        onDecision: { decision, feedback in _ = await respond(id, .approval(decision, feedback)) },
        onImplementInNewChat: model.canImplementInNewChat ? implementPlan.map { start in { start(id) } } : nil
      )
    case .approval(let model):
      WorkAgentCardStrip(
        itemId: id, draft: draft, sessionId: sessionId, card: model.displayCard(fallbackProvider: provider),
        prose: model.description, subagentName: subagentName(id), requestDetail: model.detail,
        busy: busy, fallbackProvider: provider, onAnswer: agentCardAnswerHandler(id),
        onDecision: { decision in _ = await respond(id, .approval(decision, nil)) }
      )
    case .permission(let model):
      if let card = model.agentCard {
        WorkAgentCardStrip(
          itemId: id, draft: draft, sessionId: sessionId, card: card,
          prose: model.detail ?? model.description, subagentName: subagentName(id),
          busy: busy, fallbackProvider: provider, onAnswer: agentCardAnswerHandler(id),
          onDecision: { decision in _ = await respond(id, .permission(decision)) }
        )
      } else {
        WorkPermissionCard(permission: model, busy: busy) { decision in
          _ = await respond(id, .permission(decision))
        }
      }
    case .question(let model):
      WorkStructuredQuestionCard(
        question: model, occurrenceKey: occurrenceKey, draft: draft, busy: busy,
        onSelectOption: { option, text in await respond(id, .option(model.questionId, option.value, text)) },
        onSubmitAll: { answers, text in await respond(id, .answers(answers, text)) },
        onDecline: { await respond(id, .decline) },
        onDismiss: dismissQuestion(id, model.dismissible),
        onFreeformFocusChange: { focused in pendingStrip.focusChanged(focused, id: key) },
        fallbackProvider: provider, applePlanMacName: machineName, maxCardHeight: maxHeight,
        answerError: errorMessage, onRefreshApplePlan: applePlanRefreshHandler(id),
        onCloseApplePlan: cardCloseHandler(id), linearSignInChatId: sessionId
      )
    case .sessionCard(_, let title, let card):
      switch card {
      case .display(let model):
        WorkSessionActionCard(card: model, sessionId: sessionId, canAct: canAct && !busy)
      case .openSession(let childId):
        HStack {
          Text(title).font(.subheadline).foregroundStyle(ADEColor.textPrimary)
          Spacer(minLength: 4)
          WorkChatLaunchCapsuleButton(title: "Open session", symbol: "terminal", primary: true) {
            openChildSession?(childId)
          }
          .disabled(openChildSession == nil)
        }
        .adeKitCard()
      case .signIn(let launch):
        VStack(alignment: .leading, spacing: 8) {
          Text(title).font(.subheadline.weight(.semibold)).foregroundStyle(ADEColor.textPrimary)
          CloudSignInStepDetail(signIn: launch.signIn, instanceId: launch.instanceId, launchId: launch.launchId, isCli: true) {
            if let sync = SyncService.shared {
              await AccountCloudLaunchStore.shared.refresh(launch.launchId, using: sync)
            }
          }
          .id([launch.launchId, launch.signIn.jobId, launch.signIn.signInId])
          .disabled(!canAct)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .adeKitCard()
        .adeReplayMasked()
      case .unavailable:
        Text("This request couldn’t load. Open it on its computer.")
          .font(.caption).foregroundStyle(ADEColor.warningText).adeKitCard()
      }
    case .modelSelection(let model):
      WorkModelSelectionPendingCard(
        request: model, draft: draft, busy: busy, fastModeAllowed: fastModeAllowed,
        commandScope: commandScope, personalMachineKey: personalMachineKey,
        catalogMachine: catalogMachine, catalogProject: catalogProject,
        cloudCatalog: cloudCatalog, restingCloudChatId: cloudCatalog == nil ? nil : sessionId,
        existingCloudChat: existingCloudChat || cloudCatalog != nil,
        onConfirm: { selection in _ = await respond(id, .answers(["selection": .string(selection)], nil)) },
        onCancel: { _ = await respond(id, .decline) }
      )
    }
  }
}

/// A display card has its own actions on the session’s computer.
private struct WorkSessionActionCard: View {
  let card: WorkAdeCardModel
  let sessionId: String
  let canAct: Bool

  var body: some View {
    if card.toolHold != nil {
      WorkToolHandoffCard(card: card, sessionId: sessionId, canAct: canAct)
    } else if card.variant == cloudTierRequestVariant {
      WorkCloudTierRequestCard(card: card, sessionId: sessionId, canAct: canAct)
    } else {
      // Includes WorkSponsoredPickCard and the fallback for newer variants.
      WorkAdeCardView(card: card)
    }
  }
}
