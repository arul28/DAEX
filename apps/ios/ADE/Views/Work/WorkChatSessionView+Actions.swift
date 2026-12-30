import SwiftUI
import UIKit
import AVKit
import OSLog

private let workChatHistoryLog = Logger(subsystem: "com.ade.ios", category: "WorkChatHistory")

extension WorkChatSessionView {
  @MainActor
  func prepareScrollStateForCurrentSessionIfNeeded(reason: String) {
    guard scrollStateSessionId != session.id else { return }
    resetScrollStateForCurrentSession(reason: reason)
  }

  @MainActor
  func resetScrollStateForCurrentSession(reason: String) {
    scrollStateSessionId = session.id
    isNearBottom = thread.readerPlace == nil
    unreadBelowCount = 0
    // Of the rows already here, so an older page is not taken for new messages.
    lastTimelineTailId = timelinePresentation.timelineLastId
    // The rows on screen now are not new: only rows drawn after this count.
    lastCtoDrawnRowIds = ctoLive != nil ? Set(visibleTimelineRenderEntries.map(\.id)) : []
    olderHistoryLoadTask?.cancel()
    olderHistoryLoadTask = nil
    olderHistoryLoadInFlight = false
    olderHistoryLoadError = nil
    olderHistoryTriggerArmed = true
    olderHistoryPrefillCount = 0
    olderHistoryAutomaticContinuationPending = false
    olderRevealRequested = nil
    olderHistoryEmptyPageChain = 0
    olderHistoryEmptyPageChainLimitReached = false
    olderHistoryAwaitingHostSnapshot = false
  }

  /// True while this timeline row belongs to the turn that is streaming right
  /// now. Every other row — including everything in a freshly opened chat — is
  /// history, and history renders collapsed.
  func isLiveTurnEntry(_ entryId: String) -> Bool {
    isStreamingTurn && timelineSnapshot.liveTurnEntryIds.contains(entryId)
  }

  /// `keepsOpenWhileLive` is the card's own behavior during its turn: plans and
  /// `ade_card`s render in full while they are being written, everything else
  /// opens only on a tap.
  func cardIsExpanded(_ id: String, entryId: String, keepsOpenWhileLive: Bool = false) -> Bool {
    cardExpansion.isExpanded(
      id: id,
      defaultsOpen: keepsOpenWhileLive && isLiveTurnEntry(entryId)
    )
  }

  @MainActor
  func toggleCard(_ id: String, entryId: String, keepsOpenWhileLive: Bool = false) {
    cardExpansion.toggle(
      id: id,
      defaultsOpen: keepsOpenWhileLive && isLiveTurnEntry(entryId)
    )
  }

  /// Nested rows (a file inside the changed-files panel, a call inside a tool
  /// cluster) share the central set so they survive recycling and get swept at
  /// turn end with their parent. They never auto-open.
  @MainActor
  func toggleNestedCard(_ id: String) {
    cardExpansion.toggle(id: id, defaultsOpen: false)
  }

  /// The tools/files lists behind a turn line's toggles, and which one the
  /// reader opened. State lives in the central set so it survives recycling.
  func turnWorkDisclosure(turnKey: String) -> WorkTurnWorkDisclosure {
    let completed = turnToolActivity.completedByTurnId[turnKey]
    // The CTO thread's spawn rows stand for its spawn calls.
    let activity = ctoLive != nil ? ctoTurnActivity(completed) : completed
    let files = turnToolActivity.completedFilesByTurnId[turnKey]
    let open: WorkTurnWorkSection? = cardExpansion.isExpanded(
      id: workTurnWorkExpansionId(.tools, turnKey: turnKey), defaultsOpen: false
    ) ? .tools : cardExpansion.isExpanded(
      id: workTurnWorkExpansionId(.files, turnKey: turnKey), defaultsOpen: false
    ) ? .files : nil
    var itemIds = Set<String>()
    if open != nil {
      let prefix = workTurnWorkItemExpansionPrefix(turnKey: turnKey)
      for id in cardExpansion.expandedIds where id.hasPrefix(prefix) {
        itemIds.insert(String(id.dropFirst(prefix.count)))
      }
    }
    return WorkTurnWorkDisclosure(activity: activity, files: files, open: open, expandedItemIds: itemIds)
  }

  /// Open one list, closing the other (desktop keeps one open at a time).
  @MainActor
  func toggleTurnWork(_ section: WorkTurnWorkSection, turnKey: String) {
    let id = workTurnWorkExpansionId(section, turnKey: turnKey)
    let other = workTurnWorkExpansionId(section == .tools ? .files : .tools, turnKey: turnKey)
    let opening = !cardExpansion.isExpanded(id: id, defaultsOpen: false)
    cardExpansion.set(id: other, expanded: false, defaultsOpen: false)
    cardExpansion.set(id: id, expanded: opening, defaultsOpen: false)
  }

  @MainActor
  func toggleTurnWorkItem(_ itemId: String, turnKey: String) {
    toggleNestedCard(workTurnWorkItemExpansionPrefix(turnKey: turnKey) + itemId)
  }

  @MainActor
  func requestEarlierTimelineEntries(
    automatically: Bool = false,
    allowImmediateHostSnapshotRetry: Bool = true,
    prefilling: Bool = false
  ) {
    guard !olderHistoryLoadInFlight else { return }
    olderHistoryAutomaticContinuationPending = false
    olderHistoryLoadError = nil
    olderHistoryEmptyPageChainLimitReached = false
    olderHistoryAwaitingHostSnapshot = false
    let revealedBufferedEntries = hiddenTimelineCount > 0
    if hiddenTimelineCount > 0 {
      // The paging window is an engine overlay: the next frame carries the
      // revealed rows, and they land above the viewport where the collection
      // view's anchor keeps the reader's row still.
      let nextVisibleCount = (frame?.visibleTimelineCount ?? workTimelinePageSize) + workTimelinePageSize
      let currentEntries = ctoLive != nil ? visibleTimelineRenderEntries : timelinePresentation.renderEntries
      // Re-armed in `handleFrameApplied` once the revealed rows are on screen.
      olderRevealRequested = OlderRowsReveal(visibleCount: nextVisibleCount, renderEntries: currentEntries, prefilling: prefilling)
      thread.updateOverlays { $0.visibleTimelineCount = nextVisibleCount }
    }
    // Once the locally-buffered timeline is nearly exhausted, pull the next
    // older transcript page from the host so scroll-back continues through
    // the full history instead of stopping at the initial tail fetch.
    if canRequestOlderTranscriptHistory,
       isLive || canPageOlderHistoryWhileOffline || frame?.diskHoldsOlderRows == true,
       hiddenTimelineCount <= workTimelinePageSize * 2,
       let onLoadOlderTranscript {
      olderHistoryLoadInFlight = true
      let requestedSessionId = session.id
      let visibleRowsBefore = visibleTranscriptRowCount
      olderHistoryLoadTask = Task {
        let result = await onLoadOlderTranscript()
        guard !Task.isCancelled, session.id == requestedSessionId else { return }
        olderHistoryLoadTask = nil
        olderHistoryLoadInFlight = false
        let geometry = transcriptScroller.currentGeometry
        let addedVisibleEntries = ctoLive != nil
          ? (visibleTranscriptRowCount > visibleRowsBefore)
          : result.addedTimelineEntries
        ScrollDiagnostics.shared.event("thread.olderTrigger", [
          "succeeded": result.succeeded,
          "hasMore": result.hasMoreHistory,
          "added": addedVisibleEntries,
          "automatic": automatically,
          "hidden": hiddenTimelineCount,
          "fromTop": Int(geometry?.distanceFromTop ?? -1),
        ])
        if !result.succeeded {
          if prefilling {
            workChatHistoryLog.warning("Background older-history prefill failed for session \(requestedSessionId, privacy: .public)")
            olderHistoryTriggerArmed = true
            return
          }
          olderHistoryAutomaticContinuationPending = automatically
          olderHistoryLoadError = "The connected machine did not return this history page. Your cursor was preserved."
          return
        }
        // The request that disarmed the trigger is done: arm it again, so the
        // reader still at the top can keep scrolling back.
        olderHistoryTriggerArmed = true
        if let deferralReason = result.deferralReason {
          olderHistoryTriggerArmed = false
          switch deferralReason {
          case .awaitingHostSnapshot:
            if frame?.hostSnapshotReceived == true {
              olderHistoryAwaitingHostSnapshot = false
              if allowImmediateHostSnapshotRetry {
                requestEarlierTimelineEntries(
                  automatically: automatically,
                  allowImmediateHostSnapshotRetry: false,
                  prefilling: prefilling
                )
              } else {
                olderHistoryEmptyPageChain = 0
                olderHistoryEmptyPageChainLimitReached = true
              }
            } else {
              olderHistoryAwaitingHostSnapshot = true
            }
          case .alreadyLoading:
            olderHistoryTriggerArmed = true
            if visibleTranscriptRowCount == 0 {
              olderHistoryEmptyPageChain = 0
              olderHistoryEmptyPageChainLimitReached = true
            }
          case .noCursor:
            olderHistoryEmptyPageChain = 0
            olderHistoryEmptyPageChainLimitReached = true
          }
          return
        }
        // Passive warm-up has its own small budget. Remeasure before each
        // read, even when a page yielded nothing but hidden tool activity.
        // A reader asking for earlier messages can continue past that budget.
        if prefilling {
          if !addedVisibleEntries, result.hasMoreHistory {
            if olderHistoryPrefillCount >= workChatHistoryPrefillLimit {
              olderHistoryEmptyPageChainLimitReached = true
            } else {
              transcriptScroller.requestGeometry()
            }
          }
          return
        }
        // A page that added no rows (its events all joined the oldest turn's
        // existing row) leaves the reader parked at the top with nothing new
        // to scroll to: the round-4 "ceiling". Fetch the next page at once,
        // but only then. After a page that DID add rows the geometry is read
        // before layout (it says 0 from the top), so chaining there loaded
        // every page in a burst and threw the reader to the very top.
        if !addedVisibleEntries, !revealedBufferedEntries, result.hasMoreHistory {
          if olderHistoryEmptyPageChain < workChatOlderHistoryEmptyPageChainLimit {
            olderHistoryEmptyPageChain += 1
            olderHistoryTriggerArmed = false
            requestEarlierTimelineEntries(automatically: true)
            return
          }
          olderHistoryTriggerArmed = false
          olderHistoryEmptyPageChain = 0
          olderHistoryEmptyPageChainLimitReached = true
          return
        }
        if addedVisibleEntries {
          olderHistoryEmptyPageChain = 0
          olderHistoryEmptyPageChainLimitReached = false
        } else if hiddenTimelineCount > 0 || result.hasMoreHistory {
          // A buffered reveal that added no visible rows still counts toward
          // the empty-page cap so hidden-only pages cannot loop indefinitely.
          if olderHistoryEmptyPageChain < workChatOlderHistoryEmptyPageChainLimit {
            olderHistoryEmptyPageChain += 1
          } else {
            olderHistoryTriggerArmed = false
            olderHistoryEmptyPageChain = 0
            olderHistoryEmptyPageChainLimitReached = true
            return
          }
        } else {
          olderHistoryEmptyPageChain = 0
          olderHistoryEmptyPageChainLimitReached = false
        }
        guard automatically,
              hiddenTimelineCount > 0 || result.hasMoreHistory
        else { return }
        olderHistoryAutomaticContinuationPending = true
        if !revealedBufferedEntries,
           !addedVisibleEntries,
           let geometry = transcriptScroller.currentGeometry {
          continueAutomaticOlderHistoryIfNeeded(
            distanceFromBottom: geometry.distanceFromBottom,
            contentFitsViewport: geometry.contentFitsViewport
          )
        }
      }
    } else if automatically, hiddenTimelineCount > 0 {
      olderHistoryAutomaticContinuationPending = true
    }
  }

  @MainActor
  func continueAutomaticOlderHistoryIfNeeded(
    distanceFromBottom: CGFloat,
    contentFitsViewport: Bool
  ) {
    guard olderHistoryAutomaticContinuationPending,
          !olderHistoryLoadInFlight,
          olderHistoryLoadError == nil || hiddenTimelineCount > 0
    else { return }
    guard workChatShouldContinueAutomaticOlderHistory(
      distanceFromBottom: distanceFromBottom,
      contentFitsViewport: contentFitsViewport,
      loading: olderHistoryLoadInFlight,
      hasError: olderHistoryLoadError != nil,
      hasBufferedEntries: hiddenTimelineCount > 0,
      hasHostHistory: canRequestOlderTranscriptHistory
    ) else {
      olderHistoryAutomaticContinuationPending = false
      return
    }
    olderHistoryAutomaticContinuationPending = false
    olderHistoryTriggerArmed = false
    requestEarlierTimelineEntries(automatically: true)
  }

  @MainActor
  @discardableResult
  func runSessionAction<T>(_ action: @escaping @MainActor () async -> T) async -> T {
    sessionActionCount += 1
    defer { sessionActionCount -= 1 }
    return await action()
  }

  // MARK: - Consolidated pending-input answering

  /// Optimistically hide a pending input the moment its decision is dispatched
  /// (so the consolidated strip advances to the next request without waiting for
  /// the host), run the action, then reconcile: if the command errored, roll the
  /// hide back so the card re-shows. Successful hides are cleared later by
  /// `reconcileOptimisticallyAnsweredInputs` once the occurrence leaves the derived
  /// queue.
  ///
  /// Returns whether THIS answer succeeded so callers (the accept-all sweep) can
  /// gate follow-up work on the real per-action result instead of the shared
  /// `errorMessage` binding.
  @MainActor
  @discardableResult
  func dispatchPendingInputAnswer(
    itemId: String,
    expectedOccurrence: String? = nil,
    _ op: @escaping @MainActor () async -> Void
  ) async -> Bool {
    let drafts = pendingDrafts
    let occurrence = timelineSnapshot.pendingInputQueue.occurrenceByItemId[itemId]
    if let expectedOccurrence, occurrence != expectedOccurrence { return false }
    if let occurrence {
      thread.updateOverlays { $0.answeredOccurrenceByItemId[itemId] = occurrence }
    }
    // Capture this action's outcome the instant its handler returns. Every
    // answer handler (`approveRequest`, `respondToPermission`,
    // `submitQuestionAnswers`, `respondToQuestion`, `declineQuestion`) writes
    // `errorMessage` as its final synchronous step — nil on success, a message
    // on failure — and there is no suspension point between that write and this
    // read, so the value reflects THIS command rather than an unrelated
    // concurrent action. Both the rollback below and the sweep gate key off the
    // captured local result, never a later read of the shared binding.
    let succeeded = await runSessionAction { () async -> Bool in
      await op()
      return errorMessage == nil
    }
    if succeeded, let occurrence { drafts.remove(occurrence) }
    if !succeeded, let occurrence {
      thread.updateOverlays {
        if $0.answeredOccurrenceByItemId[itemId] == occurrence {
          $0.answeredOccurrenceByItemId[itemId] = nil
        }
      }
    }
    return succeeded
  }

  /// Prune the old occurrence even if its successor already occupies the same slot.
  @MainActor
  func reconcileOptimisticallyAnsweredInputs() {
    guard !thread.overlays.answeredOccurrenceByItemId.isEmpty else { return }
    let canonical = Set(canonicalPendingInputSignature)
    thread.updateOverlays {
      $0.answeredOccurrenceByItemId = $0.answeredOccurrenceByItemId.filter { canonical.contains($0.value) }
    }
  }

  /// Freeze the offered requests on tap, before scheduling the first answer.
  @MainActor
  func startAcceptAllPendingInputs(_ displayed: [WorkBulkAcceptTarget]) {
    let sections = pendingSections
    guard !actionInFlight, let owner = bulkAcceptScope,
          pendingStrip.resolved(for: sections).showsAcceptAll(head: sections.head, eligible: displayed.count >= 2)
    else { return }
    // The shared action container is rewired by the parent on render.
    // Bind the two handlers to this session for the lifetime of the batch.
    let approve = onApproveRequest
    let permit = onRespondToPermission
    bulkAccept.start(displayed, in: owner, current: { bulkAcceptPlan }) { target, decision in
      let id = target.itemId
      switch target.kind {
      case .approval:
        return await dispatchPendingInputAnswer(itemId: id, expectedOccurrence: target.occurrence) {
          await approve(id, decision, nil)
        }
      case .permission:
        return await dispatchPendingInputAnswer(itemId: id, expectedOccurrence: target.occurrence) {
          await permit(id, decision)
        }
      }
    }
  }
}
