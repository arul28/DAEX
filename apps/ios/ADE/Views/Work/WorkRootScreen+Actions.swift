import SwiftUI
import UIKit
import AVKit

/// Mirrors desktop `shared/webClientUrl.ts`: the web client serves the same
/// https deeplinks `ade-app.dev/open` does, from its own origin. Kept as a
/// string swap on an existing link rather than a second URL builder so the two
/// forms cannot drift.
private let workWebClientHost = "app.ade-app.dev"

func workWebClientURL(for link: String) -> URL? {
  guard var components = URLComponents(string: link) else { return nil }
  components.scheme = "https"
  components.host = workWebClientHost
  components.port = nil
  return components.url
}

private struct WorkPersistedProjectionLoad {
  let sessions: [TerminalSessionSummary]
  let lanes: [LaneSummary]
  let pullRequests: [PullRequestListItem]
  let archivedLanes: [LaneSummary]
}

extension WorkRootListScreen {
  /// Put one chat in a Workstream Group, or take it out with `nil`. Optimistic
  /// locally, then the host command; a failure restores the row and says why.
  @MainActor
  func assignWorkGroup(_ session: TerminalSessionSummary, group: SessionWorkGroup?) {
    Task {
      do {
        try await syncService.setSessionWorkGroup([session.id], group: group)
        ADEHaptics.success()
        scheduleSessionPresentationRebuild()
      } catch {
        ADEHaptics.error()
        workGroupErrorMessage = error.localizedDescription
      }
    }
  }

  /// Save the create/edit sheet: a new group joins every chat the sheet was
  /// opened for; an edit renames or recolours the group on every member row.
  @MainActor
  func saveWorkGroupEditor(_ target: WorkStreamGroupEditorTarget, group: SessionWorkGroup) {
    Task {
      do {
        switch target {
        case .create(let sessionIds, _):
          try await syncService.setSessionWorkGroup(sessionIds, group: group)
        case .edit(_, let sessionIds, let groupIds):
          try await syncService.updateWorkGroup(
            group,
            groupIds: groupIds,
            memberSessionIds: sessionIds
          )
        }
        ADEHaptics.success()
        scheduleSessionPresentationRebuild()
        await reload(refreshRemote: false)
      } catch {
        ADEHaptics.error()
        workGroupErrorMessage = error.localizedDescription
      }
    }
  }

  /// Ungroup every member. Chats and their history stay; only the heading goes.
  @MainActor
  func dissolveWorkGroup(_ target: WorkStreamGroupDissolveTarget) {
    Task {
      do {
        try await syncService.dissolveWorkGroup(
          target.group,
          groupIds: target.groupIds,
          memberSessionIds: target.sessionIds
        )
        ADEHaptics.success()
        scheduleSessionPresentationRebuild()
        await reload(refreshRemote: false)
      } catch {
        ADEHaptics.error()
        workGroupErrorMessage = error.localizedDescription
      }
    }
  }

  /// Turns a regular Work chat into a DAEX Lead.
  @MainActor
  func promoteSessionToLead(_ session: TerminalSessionSummary, at place: SyncPlace) {
    guard workCanBeLead(toolType: session.toolType) else { return }
    changeLead {
      try await syncService.promoteToLead(sessionId: session.id, title: session.title, at: place)
    }
  }

  /// Turns a Lead back into a regular Work chat.
  @MainActor
  func demoteSessionFromLead(_ session: TerminalSessionSummary, at place: SyncPlace) {
    changeLead {
      try await syncService.setSessionLead(sessionId: session.id, lead: nil, clearLead: true, at: place)
    }
  }

  /// Shows a change at once (it is in this phone's database before the machine
  /// answers), then reads the list again, also after a failure puts it back.
  @MainActor
  private func changeLead(refreshRemote: Bool = false, _ change: @escaping @MainActor () async throws -> Void) {
    Task {
      do {
        try await change()
        ADEHaptics.success()
      } catch {
        ADEHaptics.error()
        leadErrorMessage = error.localizedDescription
      }
      await reloadAfterLeadChange(refreshRemote: refreshRemote)
    }
  }

  @MainActor
  private func reloadAfterLeadChange(refreshRemote: Bool = false) async {
    scheduleSessionPresentationRebuild()
    await reload(refreshRemote: refreshRemote)
  }

  func leadDeletePlan(for session: TerminalSessionSummary, at place: SyncPlace) -> WorkLeadDeletePlan? {
    syncService.leadDeletePlan(
      for: session,
      at: place,
      sessions: syncService.leadDeleteCandidateSessions(of: session, additional: mergedSessions),
      chatSummaries: chatSummaries,
      // Not the row's mark: that also counts the crew this delete leaves alone.
      listedCount: session.settledSubagentCount ?? 0
    )
  }

  var leadPresentations: WorkLeadPresentations {
    WorkLeadPresentations(
      customizing: $customizeLeadTarget,
      savingAsScout: $scoutLeadTarget,
      deleting: $leadDeletePlan,
      errorMessage: $leadErrorMessage,
      onChanged: { _ in
        await reloadAfterLeadChange()
      },
      onDeleted: { plan in
        setArchiveMarks([WorkSessionTarget(session: plan.lead, place: plan.place)], archived: false)
        await reloadAfterLeadChange(refreshRemote: true)
      },
      onMadeScout: { Task { await reloadAfterLeadChange(refreshRemote: true) } }
    )
  }

  /// Rebuilds the list off the main thread. The first build of a project, one
  /// after the list was covered, and one for the person's own choice start at
  /// once; new data waits a moment for more of it. A build that runs for the
  /// same list is let finish and then runs again: cancelled on every change, a
  /// streaming chat could keep one from ever landing.
  @MainActor
  func scheduleSessionPresentationRebuild() {
    // A copy's chats are in the database. Before they are read, a build would
    // say that there are none.
    if let projectId = syncService.activeProjectId, loadedProjectionProjectId != projectId { return }
    let scope = syncService.screenScope
    let choices = listChoices
    let choicesChanged = bookkeeping.builtChoices.map { $0 != choices } ?? false
    let listReturned = bookkeeping.listReturned
    if sessionPresentationRebuildTask != nil, bookkeeping.builtScope == scope, !choicesChanged, !listReturned {
      bookkeeping.rebuildsAgain = true
      return
    }
    let startsNow = presented.scope != scope || listReturned || choicesChanged
    sessionPresentationRebuildTask?.cancel()
    sessionPresentationRebuildGeneration += 1
    bookkeeping.listReturned = false
    bookkeeping.builtScope = scope
    bookkeeping.builtChoices = choices
    let generation = sessionPresentationRebuildGeneration
    let priority: TaskPriority = startsNow ? .userInitiated : .utility

    sessionPresentationRebuildTask = Task(priority: priority) { @MainActor in
      if !startsNow {
        try? await Task.sleep(for: .milliseconds(40))
        guard !Task.isCancelled else { return }
      }
      bookkeeping.rebuildsAgain = false
      let (input, remoteRowsAreCurrent) = sessionPresentationBuildInput()
      let built = await Task.detached(priority: priority) {
        workPrepareAndBuildRootSessionPresentation(input: input)
      }.value
      guard !Task.isCancelled, generation == sessionPresentationRebuildGeneration else { return }
      sessionPresentationRebuildTask = nil
      guard syncService.screenScope == scope else { return }
      installSessionPresentation(
        built,
        scope: scope,
        choicesChanged: choicesChanged,
        remoteRowsAreCurrent: remoteRowsAreCurrent
      )
      if bookkeeping.rebuildsAgain {
        bookkeeping.rebuildsAgain = false
        scheduleSessionPresentationRebuild()
      }
    }
  }

  @MainActor
  private func sessionPresentationBuildInput() -> (WorkRootPresentationBuildInput, Bool) {
    let inputs = bookkeeping.inputs ?? self.inputs
    let activeProjectId = syncService.activeProjectId
    let localProjectionIsCurrent = activeProjectId != nil
      && loadedProjectionProjectId == activeProjectId
    let focusedListed = inputs.primaryListsWork
    let activeRoster = syncService.activeProject.flatMap { syncService.rosterProject(for: $0) }
    let remoteRowsAreCurrent = (localProjectionIsCurrent || syncService.isAccountProjectScope)
      && inputs.remoteMachineReposProjectId == syncService.activeProject?.id
    let searchTextSnapshot = searchText
    let input = WorkRootPresentationBuildInput(
      localSessions: localProjectionIsCurrent ? sessions : [],
      localLanes: localProjectionIsCurrent ? lanes : [],
      localArchivedLanes: localProjectionIsCurrent ? archivedLanes : [],
      localChatSummaries: localProjectionIsCurrent ? chatSummaries : [:],
      syncChatSummaryCache: syncService.chatSummaryCache,
      activeRoster: activeRoster,
      focusedMachineKey: syncService.focusedMachineKey,
      openPlace: syncService.openProjectPlace,
      focusedListed: focusedListed,
      remoteMachineRepos: remoteRowsAreCurrent ? inputs.remoteMachineRepos : [],
      activeLaunches: localProjectionIsCurrent && focusedListed ? syncService.activeProjectChatLaunches() : [],
      sideChatPointerOverrides: syncService.sideChatPointerOverrides,
      knownSideChatSessionIds: syncService.knownSideChatSessionIds,
      knownIdentitySessionIds: syncService.knownIdentitySessionIds,
      deletingLaneIds: syncService.pendingLaneDeletionIds,
      focusedRosterLive: focusedRosterShowsLive() && localProjectionIsCurrent && focusedListed && activeRoster != nil,
      pullRequests: localProjectionIsCurrent ? pullRequests : [],
      githubPrs: localProjectionIsCurrent ? syncService.laneGithubPrItems : [],
      optimisticSessions: optimisticSessions,
      includeFocusedOptimistic: localProjectionIsCurrent && focusedListed,
      pendingCreationOptimisticSessions: pendingChatCreationOptimisticSessions,
      archivedSessionIdsStorage: archivedSessionIdsStorage,
      selectedStatus: selectedStatus,
      selectedLaneId: selectedLaneId,
      machineFilterStorage: machineFilterStorage,
      machineFilterOptions: inputs.machineFilterOptions,
      searchText: searchTextSnapshot,
      terminalBuffers: searchTextSnapshot.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? [:] : syncService.terminalBuffers,
      organization: WorkSessionOrganization(rawValue: sessionOrganizationRaw) ?? .byLane,
      pinnedLaneIds: workPinnedLaneIds,
      foldBusyLanes: foldBusyLanes,
      laneReturnState: bookkeeping.laneReturnState,
      workGroupReturnState: bookkeeping.workGroupReturnState,
      rosterStartedAtBySessionId: bookkeeping.rosterStartedAtBySessionId,
      hiddenSessionIds: syncService.cloudDeletesToHide()
    )
    return (input, remoteRowsAreCurrent)
  }

  @MainActor
  private func installSessionPresentation(
    _ built: WorkRootPreparedPresentationResult,
    scope: String,
    choicesChanged: Bool,
    remoteRowsAreCurrent: Bool
  ) {
    let next = built.presentation
    let isFirst = presented.scope != scope
    let foundNone = next.mergedSessions.isEmpty
    let readIsComplete = workReadIsComplete(bookkeeping.inputs ?? inputs)
    // The rows of the project's other copy stay until this copy's arrive, or a
    // finished read says that it has none.
    if isFirst, foundNone, !readIsComplete, !sessionPresentation.mergedSessions.isEmpty { return }

    syncService.setWorkListRemoteChats(built.remoteChats)
    for sessionId in built.startedElsewhereIds {
      optimisticSessions[sessionId] = nil
      chatSummaries[sessionId] = nil
    }
    bookkeeping.laneReturnState = next.laneReturnState
    bookkeeping.workGroupReturnState = next.workGroupReturnState
    for (sessionId, startedAt) in built.rosterStartedAtBySessionId {
      bookkeeping.rosterStartedAtBySessionId[sessionId] = startedAt
    }
    if remoteRowsAreCurrent {
      bookkeeping.rosterStartedAtBySessionId = bookkeeping.rosterStartedAtBySessionId.filter {
        next.rowById[$0.key] != nil
      }
    }
    show(next, movesRows: !isFirst && !choicesChanged)
    let nowPresented = WorkListPresented(
      scope: scope,
      isEmpty: foundNone && (readIsComplete || (!isFirst && presented.isEmpty))
    )
    if presented != nowPresented { presented = nowPresented }
    // Under a chat the list goes on reading until it has rows, or knows that
    // there are none.
    if firstReadPending, !foundNone || readIsComplete { firstReadPending = false }
    rememberList(next)
    pruneSelection(toVisible: next.mergedSessions)
    prefetchChatThreads(for: next.displaySessions)
    pruneStaleQuietOpenMarkers(
      sessions: next.laneQuietReferenceSessions,
      workStreamGroups: next.workStreamGroups,
      chatSummaries: built.effectiveChatSummaries,
      archivedSessionIds: next.archivedSessionIds,
      showingArchived: selectedStatus == .archived,
      organization: next.organization
    )
    // Re-arm unconditionally, even when the presentation was unchanged: the
    // deadline this rebuild just crossed is gone, and the next one has to be
    // scheduled off the rows that are actually on screen.
    armSnoozeRegroupRefresh(
      sessions: next.mergedSessions,
      chatSummaries: built.effectiveChatSummaries
    )
  }

  /// `movesRows`: new data for the list on screen. What the rows say changes at
  /// once, a chat that now needs the person included. Rows only change places
  /// while the list rests, so none moves away under a finger.
  @MainActor
  private func show(_ next: WorkRootSessionPresentation, movesRows: Bool) {
    bookkeeping.heldPresentation = nil
    guard movesRows, !next.hasSamePlaces(as: sessionPresentation) else {
      if sessionPresentation != next { sessionPresentation = next }
      return
    }
    guard !bookkeeping.listIsMoving else {
      bookkeeping.heldPresentation = next
      let kept = next.keepingPlaces(of: sessionPresentation)
      if sessionPresentation != kept { sessionPresentation = kept }
      return
    }
    bookkeeping.places.moveRows(reduceMotion: reduceMotion) { sessionPresentation = next }
  }

  /// The list came to rest: the newest order, once.
  @MainActor
  func showHeldPresentation() {
    guard !bookkeeping.listIsMoving, let held = bookkeeping.heldPresentation else { return }
    show(held, movesRows: true)
  }

  /// Keeps the list for the next time this project is opened
  /// (`WorkListMemory`). A lane link's own framing is not how it was left.
  @MainActor
  private func rememberList(_ presentation: WorkRootSessionPresentation) {
    guard !workViewStateDeeplinkActive else { return }
    #if DEBUG
    if WorkRootPreviewFixture.active != nil { return }
    #endif
    WorkListMemory(
      projectId: loadedProjectionProjectId,
      sessions: sessions,
      lanes: lanes,
      archivedLanes: archivedLanes,
      chatSummaries: chatSummaries,
      pullRequests: pullRequests,
      presentation: presentation,
      presented: presented
    ).store(syncService)
  }

  /// Drops selected rows that are no longer in the list. Runs where the
  /// presentation is replaced, instead of an `.onChange` over every session id
  /// that the body had to map and compare on each evaluation.
  @MainActor
  func pruneSelection(toVisible sessions: [TerminalSessionSummary]) {
    guard !selectedSessionIds.isEmpty else { return }
    let pruned = selectedSessionIds.intersection(sessions.map(\.id))
    guard pruned.count != selectedSessionIds.count else { return }
    selectedSessionIds = pruned
    if pruned.isEmpty && isSelecting {
      withAnimation(.snappy) { isSelecting = false }
    }
  }

  /// Work list prefetch (thread engine I6): warm the engines for the chats the
  /// list shows first and every chat with a live turn, at utility priority, so a
  /// tap paints from a folded frame. Fires only when that set changes.
  @MainActor
  func prefetchChatThreads(for displaySessions: [TerminalSessionSummary]) {
    let ids = workChatPrefetchSessionIds(displaySessions)
    guard ids != bookkeeping.lastPrefetchSessionIds else { return }
    bookkeeping.lastPrefetchSessionIds = ids
    guard !ids.isEmpty else { return }
    syncService.warmChatThreads(sessionIds: ids)
  }

  /// Snooze expiry is DERIVED from the clock (`isSessionSnoozed`) — there is no
  /// scheduler and no persisted wake event, on any surface. But this screen
  /// CACHES the grouped output in `sessionPresentation`, so a lapsed deadline
  /// would otherwise leave the row parked in the Snoozed tail until some
  /// unrelated change forced a rebuild. Mirrors the desktop `useWorkSessions`
  /// fix: exactly one pending wait, armed only while something is snoozed,
  /// fired at the NEAREST deadline, clamped so the ~100-year "Until I'm asked"
  /// preset can't be scheduled literally. Not a fixed-interval poll.
  @MainActor
  func armSnoozeRegroupRefresh(
    sessions: [TerminalSessionSummary],
    chatSummaries: [String: AgentChatSessionSummary]
  ) {
    snoozeRegroupTask?.cancel()
    snoozeRegroupTask = nil
    guard let delay = workSnoozeRegroupDelay(sessions: sessions, chatSummaries: chatSummaries) else { return }
    snoozeRegroupTask = Task { @MainActor in
      try? await Task.sleep(for: .seconds(delay))
      guard !Task.isCancelled else { return }
      snoozeRegroupTask = nil
      // Feeds `sessionPresentationTaskKey`, which re-runs the rebuild against a
      // fresh `Date()` and re-arms the next wait from there.
      snoozeEpoch &+= 1
    }
  }

  @MainActor
  func cancelSnoozeRegroupRefresh() {
    snoozeRegroupTask?.cancel()
    snoozeRegroupTask = nil
  }

  /// Another project is open, or another copy of the same one. `keepingShown`:
  /// the same project handed over to a computer's copy. Its rows stay on screen
  /// until that copy's first build replaces them in one update; cleared here,
  /// the list went blank and came back.
  @MainActor
  func showProjectRows(keepingShown: Bool) {
    sessionPresentationRebuildTask?.cancel()
    sessionPresentationRebuildTask = nil
    sessionPresentationRebuildGeneration += 1
    cancelSnoozeRegroupRefresh()
    bookkeeping.rebuildsAgain = false
    bookkeeping.heldPresentation = nil
    bookkeeping.builtChoices = nil
    let memory = WorkListMemory.recall(syncService)
    loadedProjectionProjectId = memory?.projectId
    sessions = memory?.sessions ?? []
    lanes = memory?.lanes ?? []
    archivedLanes = memory?.archivedLanes ?? []
    chatSummaries = memory?.chatSummaries ?? [:]
    pullRequests = memory?.pullRequests ?? []
    optimisticSessions = [:]
    if !keepingShown {
      sessionPresentation = memory?.presentation ?? .empty
      presented = memory?.presented ?? WorkListPresented()
      bookkeeping.laneReturnState = .empty
      bookkeeping.workGroupReturnState = .empty
      bookkeeping.rosterStartedAtBySessionId = [:]
      selectedSessionIds = []
      isSelecting = false
      errorMessage = nil
      cloudReadFailed = false
    }
    firstReadPending = true
    lastWorkProjectionReloadRevision = nil
    lastWorkLocalProjectionReload = .distantPast
    lastCoalescedChatSummaryRefresh = .distantPast
    bookkeeping.summaryLaneSignatures = [:]
    bookkeeping.readSummaryLaneIds = []
    bookkeeping.lastFullChatSummarySweep = .distantPast
  }

  /// No computer's copy is open: there is no database to read rows from. What
  /// the list shows comes from the rosters and stays.
  @MainActor
  private func dropDatabaseRows() {
    guard loadedProjectionProjectId != nil
      || !sessions.isEmpty
      || !lanes.isEmpty
      || !chatSummaries.isEmpty
      || !pullRequests.isEmpty
    else { return }
    loadedProjectionProjectId = nil
    sessions = []
    lanes = []
    archivedLanes = []
    chatSummaries = [:]
    pullRequests = []
    optimisticSessions = [:]
    lastWorkProjectionReloadRevision = nil
  }

  /// Whether the open computer's roster counts as live for the list. It starts
  /// over with every connection, and a return to the app makes a new one: the
  /// roster from before stands until the new one is here.
  @MainActor
  private func focusedRosterShowsLive() -> Bool {
    guard syncService.presentedLink.showsLive else {
      bookkeeping.rosterLiveMachineKey = nil
      return false
    }
    let machineKey = syncService.focusedMachineKey
    if syncService.rosterLiveOnConnection {
      bookkeeping.rosterLiveMachineKey = machineKey
      return true
    }
    return syncService.presentedLink == .resuming
      || (machineKey != nil && bookkeeping.rosterLiveMachineKey == machineKey)
  }

  @MainActor
  func hydrateSearchOutputBuffersIfNeeded() async {
    guard isLive, isWorkRootActive else { return }
    guard !searchText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return }
    // Another machine's terminal rows are left out: the focused machine
    // cannot serve their output.
    let candidates = mergedSessions
      .filter { session in
        !workIsRemoteMachineTerminalRow(session)
          && syncService.terminalBuffers[session.id] == nil
          && normalizedWorkChatSessionStatus(session: session, summary: chatSummaries[session.id]) != "ended"
      }
      .prefix(8)
    guard !candidates.isEmpty else { return }

    for session in candidates {
      guard isLive, !Task.isCancelled else { return }
      try? await syncService.subscribeTerminal(sessionId: session.id)
    }
    scheduleSessionPresentationRebuild()
  }

  /// Ends when the rows were read and are on screen. The rest goes on after it
  /// and only changes what rows say: held open for the slowest computer, the
  /// list hung pulled down while its rows changed in waves.
  @MainActor
  func refreshFromPullGesture() async {
    // A computer made since the last look (from the web, another phone or a
    // New computer) lists its chats once the account's machines and ADE Cloud
    // computers are read again.
    let cloud = Task { @MainActor in
      let read = await syncService.readCloudForPull()
      if cloudReadFailed == read { cloudReadFailed = !read }
    }
    // With no computer's copy open that read is the whole refresh.
    guard syncService.activeProjectId != nil else {
      await cloud.value
      if !cloudReadFailed { refreshFeedbackToken += 1 }
      return
    }
    await reload(refreshRemote: true, clearRetainedWorkSessions: true, awaitsSummaries: false)
    scheduleSessionPresentationRebuild()
    await sessionPresentationRebuildTask?.value
    if errorMessage == nil { refreshFeedbackToken += 1 }
  }

  #if DEBUG
  /// `-adePreviewScreen work-list`: installs the fixture rows in place of the
  /// replicated database, which is empty on a simulator with no machine. Returns
  /// true when a fixture is active so the caller skips its database read.
  @MainActor
  func installPreviewFixtureIfActive() -> Bool {
    guard let fixture = WorkRootPreviewFixture.active else { return false }
    loadedProjectionProjectId = syncService.activeProjectId
    if sessions != fixture.sessions { sessions = fixture.sessions }
    if lanes != fixture.lanes { lanes = fixture.lanes }
    if pullRequests != fixture.pullRequests { pullRequests = fixture.pullRequests }
    if chatSummaries != fixture.chatSummaries { chatSummaries = fixture.chatSummaries }
    if let sessionId = fixture.pushChatSessionId, let delay = fixture.pushChatAfter {
      fixture.pushChatSessionId = nil
      Task { @MainActor in
        try? await Task.sleep(for: .seconds(delay))
        let route = WorkSessionRoute(sessionId: sessionId)
        openRoute = route
        path.append(route)
      }
    }
    return true
  }
  #endif

  /// `awaitsSummaries`: also wait for every lane's chat list from the computer.
  @MainActor
  func reload(
    refreshRemote: Bool = false,
    clearRetainedWorkSessions: Bool = false,
    awaitsSummaries: Bool = true
  ) async {
    #if DEBUG
    if installPreviewFixtureIfActive() { return }
    #endif
    guard let requestedProjectId = syncService.activeProjectId else {
      dropDatabaseRows()
      return
    }
    // A remote refresh needs a link, and waits for one that is being dialed
    // after a return to the app. With none it would only write a "requires a
    // live connection" failure over the cached rows; the person asking (Retry,
    // pull to refresh) gets the links recovering instead, and the attach that
    // follows re-hydrates the list.
    let linkLive = syncService.canAskForLiveRequests()
    if refreshRemote, !linkLive {
      syncService.recoverConnectionsIfStale(reason: "work_reload")
    }
    let remote = refreshRemote && linkLive
    do {
      if remote {
        try? await syncService.refreshWorkSessions(clearRetained: clearRetainedWorkSessions)
        if selectedStatus == .archived {
          await syncService.loadArchivedWorkSessions()
        }
        guard requestedProjectId == syncService.activeProjectId else { return }
      }
      guard var projection = try await loadPersistedWorkProjection(for: requestedProjectId) else { return }
      if remote, projection.lanes.filter({ $0.archivedAt == nil }).isEmpty {
        try? await syncService.refreshLaneSnapshots()
        guard requestedProjectId == syncService.activeProjectId else { return }
        guard let refreshed = try await loadPersistedWorkProjection(for: requestedProjectId) else { return }
        projection = refreshed
      }
      guard installPersistedWorkProjection(projection, for: requestedProjectId) else { return }
      // Layer in GitHub PRs opened outside ADE (matched by branch). Best-effort,
      // non-blocking, internally throttled; pull-to-refresh forces a fresh fetch.
      Task { await syncService.refreshLaneGithubPrItems(force: refreshRemote) }
      if isLive {
        lastCoalescedChatSummaryRefresh = Date()
        bookkeeping.lastFullChatSummarySweep = Date()
        let previous = bookkeeping.summaryLaneSignatures
        bookkeeping.summaryLaneSignatures = workLaneSessionSignatures(projection.sessions)
        let lanes = projection.lanes
        let summaries = Task { @MainActor in
          await refreshChatSummaries(for: lanes, projectId: requestedProjectId, previousSignatures: previous)
        }
        if awaitsSummaries { await summaries.value }
      }
      if errorMessage != nil {
        errorMessage = nil
      }
    } catch {
      guard requestedProjectId == syncService.activeProjectId else { return }
      let message = error.localizedDescription
      if errorMessage != message {
        errorMessage = message
      }
    }
  }

  @MainActor
  private func loadPersistedWorkProjection(
    for projectId: String
  ) async throws -> WorkPersistedProjectionLoad? {
    // Read off the main actor (see `fetchWorkListProjection`); the result
    // lands in one install below.
    let rows = await syncService.fetchWorkListProjection()
    guard projectId == syncService.activeProjectId else { return nil }
    return WorkPersistedProjectionLoad(
      sessions: rows.sessions,
      lanes: rows.lanes,
      pullRequests: rows.pullRequests,
      archivedLanes: rows.archivedLanes
    )
  }

  @MainActor
  private func installPersistedWorkProjection(
    _ projection: WorkPersistedProjectionLoad,
    for projectId: String
  ) -> Bool {
    guard projectId == syncService.activeProjectId else { return false }
    if loadedProjectionProjectId != projectId {
      chatSummaries = [:]
      optimisticSessions = [:]
    }
    loadedProjectionProjectId = projectId
    if sessions != projection.sessions {
      sessions = projection.sessions
    }
    let activeLanes = projection.lanes.filter { $0.archivedAt == nil }
    if lanes != activeLanes {
      lanes = activeLanes
    }
    if pullRequests != projection.pullRequests {
      pullRequests = projection.pullRequests
    }
    if archivedLanes != projection.archivedLanes {
      archivedLanes = projection.archivedLanes
    }
    var nextOptimisticSessions = optimisticSessions
    for session in projection.sessions where nextOptimisticSessions[session.id] != nil {
      nextOptimisticSessions[session.id] = nil
    }
    if optimisticSessions != nextOptimisticSessions {
      optimisticSessions = nextOptimisticSessions
    }
    // The first rows of a project go up now, not after what the callers ask
    // its computer next.
    if presented.scope != syncService.screenScope { scheduleSessionPresentationRebuild() }
    return true
  }

  /// Applies replicated SQLite rows to the Work list without fanning out per-lane host `listChatSessions` on every CRDT tick.
  @MainActor
  func reloadFromPersistedProjection() async {
    #if DEBUG
    if installPreviewFixtureIfActive() { return }
    #endif
    guard let requestedProjectId = syncService.activeProjectId else {
      dropDatabaseRows()
      return
    }
    do {
      guard let projection = try await loadPersistedWorkProjection(for: requestedProjectId) else { return }
      // Main-thread time only: the reads above no longer run here, and the
      // chat-summary refresh below awaits the network.
      let installStart = CACurrentMediaTime()
      let installed = installPersistedWorkProjection(projection, for: requestedProjectId)
      ScrollDiagnostics.shared.record(.workListReload, since: installStart)
      guard installed else { return }
      Task { await syncService.refreshLaneGithubPrItems() }
      if isLive {
        let now = Date()
        let minimumSummaryRefreshInterval = syncService.prefersReducedSyncLoad ? 8.0 : 2.6
        if now.timeIntervalSince(lastCoalescedChatSummaryRefresh) >= minimumSummaryRefreshInterval {
          lastCoalescedChatSummaryRefresh = now
          // A CRDT tick only needs the lanes whose chats changed. Most ticks
          // are other tables (lanes, PRs, state snapshots): asking every lane
          // for its chat list on each of them was ~1 request every 4 s idle.
          let fullSweep = now.timeIntervalSince(bookkeeping.lastFullChatSummarySweep) >= workChatSummaryFullSweepInterval
          let signatures = workLaneSessionSignatures(projection.sessions)
          let changed = workLanesNeedingSummaryRefresh(
            signatures: signatures,
            previous: bookkeeping.summaryLaneSignatures,
            sessions: projection.sessions,
            summaries: chatSummaries
          )
          if fullSweep || !changed.isEmpty {
            if fullSweep { bookkeeping.lastFullChatSummarySweep = now }
            let previous = bookkeeping.summaryLaneSignatures
            bookkeeping.summaryLaneSignatures = signatures
            ScrollDiagnostics.shared.event("work.summaryRefresh", [
              "lanes": fullSweep ? projection.lanes.count : changed.count,
              "full": fullSweep,
            ])
            await refreshChatSummaries(
              for: fullSweep ? projection.lanes : projection.lanes.filter { changed.contains($0.id) },
              projectId: requestedProjectId,
              previousSignatures: previous
            )
          }
        }
      }
      if errorMessage != nil {
        errorMessage = nil
      }
    } catch {
      guard requestedProjectId == syncService.activeProjectId else { return }
      let message = error.localizedDescription
      if errorMessage != message {
        errorMessage = message
      }
    }
  }

  @MainActor
  func refreshChatSummaries(
    for lanes: [LaneSummary],
    projectId: String,
    previousSignatures: [String: Int]
  ) async {
    let lanesToRefresh: [LaneSummary] = {
      let activeLanes = lanes.filter { $0.archivedAt == nil }
      guard syncService.prefersReducedSyncLoad else { return activeLanes }
      let relevantLaneIds = Set((sessions + Array(optimisticSessions.values)).map(\.laneId))
      let candidates = activeLanes.filter { relevantLaneIds.contains($0.id) }
      // prefix(6) without prioritization can drop the lane the user is
      // looking at OR a lane currently awaiting input. Order so the selected
      // lane is first, then lanes with awaiting-input / live sessions, then
      // the remainder, before truncating.
      let allSessions = sessions + Array(optimisticSessions.values)
      let priorityLaneIds: Set<String> = Set(allSessions.compactMap { session in
        let status = normalizedWorkChatSessionStatus(session: session, summary: chatSummaries[session.id])
        return (status == "awaiting-input" || status == "active") ? session.laneId : nil
      })
      let selected = selectedLaneId
      let prioritized = candidates.sorted { lhs, rhs in
        let lhsRank = laneRefreshPriorityRank(laneId: lhs.id, selectedLaneId: selected, priorityLaneIds: priorityLaneIds)
        let rhsRank = laneRefreshPriorityRank(laneId: rhs.id, selectedLaneId: selected, priorityLaneIds: priorityLaneIds)
        return lhsRank < rhsRank
      }
      // A lane left out here is asked for on a later tick, if it was never read
      // or has changed since it was.
      for lane in prioritized.dropFirst(6) {
        bookkeeping.summaryLaneSignatures[lane.id] = bookkeeping.readSummaryLaneIds.contains(lane.id)
          ? previousSignatures[lane.id] : nil
      }
      return Array(prioritized.prefix(6))
    }()

    let bk = bookkeeping
    if bk.chatSummaryRefreshProjectId != projectId {
      bk.chatSummaryRefreshTask?.cancel()
      bk.chatSummaryRefreshTask = nil
      bk.chatSummaryRefreshGeneration += 1
      bk.chatSummaryRefreshProjectId = projectId
      bk.inFlightSummaryLaneIds.removeAll()
      bk.queuedSummaryLaneIds.removeAll()
      bk.queuedSummaryLaneIdSet.removeAll()
    }

    // Deduplicate and enqueue requested lanes onto the project's single bounded
    // drain loop. Overlapping ticks for the same project never cancel in-flight
    // RPCs (which would drop their summaries) and never issue duplicate
    // concurrent RPCs for the same lane; any lane re-requested while in flight
    // runs once in the immediately following batch.
    for lane in lanesToRefresh {
      if bk.queuedSummaryLaneIdSet.insert(lane.id).inserted {
        bk.queuedSummaryLaneIds.append(lane.id)
      }
    }
    guard !bk.queuedSummaryLaneIds.isEmpty || bk.chatSummaryRefreshTask != nil else { return }

    if bk.chatSummaryRefreshTask == nil {
      let generation = bk.chatSummaryRefreshGeneration
      let service = syncService
      bk.chatSummaryRefreshTask = Task { @MainActor in
        defer {
          if bk.chatSummaryRefreshGeneration == generation {
            bk.chatSummaryRefreshTask = nil
          }
        }
        while !Task.isCancelled,
              bk.chatSummaryRefreshGeneration == generation,
              !bk.queuedSummaryLaneIds.isEmpty {
          let batch = bk.queuedSummaryLaneIds
          bk.queuedSummaryLaneIds.removeAll(keepingCapacity: true)
          bk.queuedSummaryLaneIdSet.removeAll(keepingCapacity: true)

          let updated = await workFetchLaneChatSummariesBounded(
            laneIds: batch,
            maxConcurrent: workChatSummaryRefreshMaxConcurrency
          ) { laneId in
            let acquired = await MainActor.run { () -> Bool in
              guard bk.chatSummaryRefreshGeneration == generation else { return false }
              return bk.inFlightSummaryLaneIds.insert(laneId).inserted
            }
            guard acquired else { return [] }
            let summaries = try? await service.listChatSessions(laneId: laneId)
            await MainActor.run {
              guard bk.chatSummaryRefreshGeneration == generation else { return }
              bk.inFlightSummaryLaneIds.remove(laneId)
              if summaries != nil { bk.readSummaryLaneIds.insert(laneId) }
            }
            return (summaries ?? []).map { ($0.sessionId, $0) }
          }

          guard !Task.isCancelled,
                bk.chatSummaryRefreshGeneration == generation,
                projectId == service.activeProjectId,
                loadedProjectionProjectId == projectId
          else { return }

          // Keep the currently-open session(s) in the relevant set even when this
          // partial refresh (prefix(6) lanes, or a lane whose listChatSessions threw)
          // didn't return them. `subscribedChatSessionIds` reflects the open
          // WorkSessionDestinationView(s); without this the open chat's summary is
          // filtered out of `nextSummaries`, which reseeds a nil `initialChatSummary`
          // on the next navigation rebuild and blanks the composer controls.
          let relevantSessionIds = Set((sessions + Array(optimisticSessions.values)).map(\.id))
            .union(updated.keys)
            .union(service.subscribedChatSessionIds)
          var nextSummaries = chatSummaries.filter { relevantSessionIds.contains($0.key) }
          for (sessionId, summary) in updated {
            nextSummaries[sessionId] = summary
          }
          if chatSummaries != nextSummaries {
            chatSummaries = nextSummaries
          }
          service.cacheChatSummaries(nextSummaries)
        }
      }
    }
    if let task = bk.chatSummaryRefreshTask {
      await task.value
    }
  }

  func toggleArchive(_ session: TerminalSessionSummary, at place: SyncPlace) {
    Task {
      do {
        let archives = !archivedSessionIds.contains(session.id)
        if isChatSession(session) {
          if archives {
            try await syncService.archiveChatSession(sessionId: session.id, at: place)
          } else {
            try await syncService.unarchiveChatSession(sessionId: session.id, at: place)
          }
        }
        applyArchivedSessionOverride([WorkSessionTarget(session: session, place: place)], archived: archives)
        if isChatSession(session) { await reload(refreshRemote: true) }
      } catch {
        ADEHaptics.error()
        errorMessage = error.localizedDescription
      }
    }
  }

  func togglePin(_ session: TerminalSessionSummary) {
    // Another computer keeps its chats' pins, and one that does not reach it
    // fails without a word.
    if let machineKey = workParseRemoteLaneId(session.laneId)?.machineKey,
       let machine = syncService.machineFleet?.machine(for: machineKey),
       let away = WorkAwayMachine(machine), away.blockedLine != nil {
      ADEHaptics.error()
      actionErrorMessage = away.hint
      return
    }
    Task {
      do {
        try await syncService.setSessionPinned(sessionId: session.id, pinned: !session.pinned)
        await reload()
      } catch {
        ADEHaptics.error()
        errorMessage = error.localizedDescription
      }
    }
  }

  // MARK: - Session lifecycle (ADE-125)
  //
  // Every one of these is a host command: the phone is a controller and never
  // runs agents, so it never owns a lifecycle column. `SyncService` shows the
  // change immediately — a local pending overlay for the host-authoritative
  // settle columns, an optimistic write for the snooze overlay — drops or rolls
  // that back if the host rejects, and `reload()` reconciles against the
  // replicated truth.

  private func runSessionLifecycle(_ work: @escaping () async throws -> Void) {
    Task {
      do {
        try await work()
        await reload()
      } catch {
        ADEHaptics.error()
        let message = error.localizedDescription
        // Reconcile against replicated truth first — `SyncService` has already
        // dropped the pending settle overlay / rolled the optimistic snooze
        // column back — and only then surface the
        // failure. This must NOT go through `errorMessage`: every successful
        // projection load clears that (`reload()` here, and
        // `reloadFromPersistedProjection()` on the very next CRDT tick, which
        // the rollback write itself schedules), so a host rejection would
        // leave nothing but a haptic. `actionErrorMessage` is the surface
        // bulk actions already use for exactly this.
        await reload()
        actionErrorMessage = message
      }
    }
  }

  func settleSession(_ session: TerminalSessionSummary) {
    runSessionLifecycle { [syncService] in
      try await syncService.settleSession(sessionId: session.id)
    }
  }

  /// Desktop's "Dismiss & settle": clears the row's pending prompt as part of
  /// settling it. Only ever called for a row the menu resolved as needs-you —
  /// the host rejects the dismiss flag on a row with nothing pending, so it is
  /// a distinct action rather than a flag the caller may guess at.
  func dismissAndSettleSession(_ session: TerminalSessionSummary) {
    runSessionLifecycle { [syncService] in
      try await syncService.settleSession(sessionId: session.id, dismissPendingInput: true)
    }
  }

  func unsettleSession(_ session: TerminalSessionSummary) {
    runSessionLifecycle { [syncService] in
      try await syncService.unsettleSession(sessionId: session.id)
    }
  }

  /// The explicit keep-active pin. Suppresses settle — derived (a clean exit)
  /// and declared alike — so a finished PTY keeps a real lifecycle action
  /// instead of being stuck in the quiet tier forever.
  func keepSessionActive(_ session: TerminalSessionSummary) {
    runSessionLifecycle { [syncService] in
      try await syncService.setSessionSettleOverride(sessionId: session.id, override: .active)
    }
  }

  func snoozeSession(_ session: TerminalSessionSummary, duration: WorkSnoozeDuration) {
    guard let deadline = duration.deadline() else { return }
    runSessionLifecycle { [syncService] in
      try await syncService.snoozeSession(sessionId: session.id, until: deadline)
    }
  }

  func wakeSession(_ session: TerminalSessionSummary) {
    runSessionLifecycle { [syncService] in
      try await syncService.wakeSession(sessionId: session.id, reason: .manual)
    }
  }

  func demoteSessionToPeer(_ session: TerminalSessionSummary) {
    runSessionLifecycle { [syncService] in
      _ = try await syncService.updateChatSession(sessionId: session.id, spawnKind: "peer")
    }
  }

  func promoteSessionToSubagent(_ session: TerminalSessionSummary) {
    runSessionLifecycle { [syncService] in
      _ = try await syncService.updateChatSession(sessionId: session.id, spawnKind: "subagent")
    }
  }

  /// The woke marker exists to explain why a snoozed row came back. Visiting
  /// the row is the explanation being read, so drop it then — quietly, since a
  /// failure here must never block navigation.
  func clearWokeMarkerOnVisit(_ session: TerminalSessionSummary) {
    // Only a PERSISTED marker needs clearing. A purely derived one (the snooze
    // simply lapsed, so the host never wrote a marker) has nothing to clear.
    let wokeAt = session.wokeAt?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    guard !wokeAt.isEmpty else { return }
    Task { [syncService] in
      try? await syncService.clearSessionWokeMarker(sessionId: session.id)
    }
  }

  func beginRename(_ session: TerminalSessionSummary) {
    renameTarget = session
    renameText = session.title
  }

  @MainActor
  func submitRename(target capturedTarget: TerminalSessionSummary? = nil, title capturedTitle: String? = nil) async {
    guard let renameTarget = capturedTarget ?? renameTarget else { return }
    let trimmedTitle = (capturedTitle ?? renameText).trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmedTitle.isEmpty else {
      ADEHaptics.error()
      errorMessage = "Session title cannot be empty."
      return
    }
    if CursorCloudNaming.ownsName(
      chatSummaries[renameTarget.id]?.cursorCloudAgentId ?? renameTarget.cursorCloudAgentId
    ) {
      ADEHaptics.error()
      errorMessage = CursorCloudNaming.renameBlockedMessage
      return
    }
    do {
      try await syncService.updateSessionMeta(
        sessionId: renameTarget.id,
        title: trimmedTitle,
        manuallyNamed: true
      )
      _ = try? await syncService.updateChatSession(
        sessionId: renameTarget.id,
        title: trimmedTitle,
        manuallyNamed: true
      )
      if var summary = chatSummaries[renameTarget.id] {
        summary.title = trimmedTitle
        chatSummaries[renameTarget.id] = summary
        syncService.cacheChatSummary(summary)
      }
      if var session = optimisticSessions[renameTarget.id] {
        session.title = trimmedTitle
        optimisticSessions[renameTarget.id] = session
      }
      self.renameTarget = nil
      renameText = ""
      await reload()
    } catch {
      ADEHaptics.error()
      errorMessage = error.localizedDescription
    }
  }

  func copySessionId(_ session: TerminalSessionSummary) {
    UIPasteboard.general.string = session.id
  }

  func copySessionDeepLink(_ session: TerminalSessionSummary) {
    UIPasteboard.general.string = sessionDeepLink(session)
  }

  func openSessionInWeb(_ session: TerminalSessionSummary) {
    guard let url = workWebClientURL(for: sessionDeepLink(session)) else { return }
    UIApplication.shared.open(url)
  }

  private func sessionDeepLink(_ session: TerminalSessionSummary) -> String {
    let laneId = resolvedWorkNavigationLaneId(for: session, lanes: lanes)
    let lane = lanes.first(where: { $0.id == laneId })
    let pullRequest = pullRequests.first(where: { $0.laneId == laneId })
    let target = syncService.laneDeeplinkTarget(laneId: syncService.laneId(laneId, ofChat: session.id))
    return workSessionDeepLink(
      sessionId: session.id,
      laneId: target.laneId,
      envelope: LaneDeeplinkHelpers.envelope(lane: lane, pullRequest: pullRequest),
      ownership: target.ownership
    )
  }

  func goToLane(_ session: TerminalSessionSummary) {
    openInLanes(syncService.laneId(resolvedWorkNavigationLaneId(for: session, lanes: lanes), ofChat: session.id))
  }

  func openInLanes(_ laneId: String) {
    Task { @MainActor in
      // Context-menu actions fire before iOS finishes dismissing the menu. Wait
      // briefly so Lanes can present detail without feeling sluggish.
      try? await Task.sleep(for: .milliseconds(200))
      syncService.requestedLaneNavigation = LaneNavigationRequest(laneId: laneId)
    }
  }

  func openPullRequest(_ session: TerminalSessionSummary, tag: LanePrTag) {
    let laneId = resolvedWorkNavigationLaneId(for: session, lanes: lanes)
    Task { @MainActor in
      // Same menu-dismissal wait as goToLane so the cross-tab request isn't
      // published while the context menu is still animating away.
      try? await Task.sleep(for: .milliseconds(450))
      syncService.requestedPrNavigation = PrNavigationRequest(tag: tag, laneId: laneId)
    }
  }

  /// Header-tag variant of `openPullRequest` — navigates straight to a lane
  /// section's primary PR in the PRs tab (no owning session row). Reuses the
  /// same `requestedPrNavigation` cross-tab handoff.
  func openLanePullRequest(tag: LanePrTag, laneId: String?) {
    Task { @MainActor in
      syncService.requestedPrNavigation = PrNavigationRequest(tag: tag, laneId: laneId)
    }
  }

  /// A row carried over from the project's other copy names its lane the way
  /// that copy did. Until this copy's own rows are up, a tap opens the chat
  /// this copy lists under that id.
  @MainActor
  private func currentRow(_ session: TerminalSessionSummary) -> TerminalSessionSummary {
    guard presented.scope != syncService.screenScope else { return session }
    if let found = syncService.workShownRemoteChat(sessionId: session.id) {
      syncService.setRemoteMachineChatScope(
        sessionId: session.id,
        machineKey: found.repo.machineKey,
        projectId: found.repo.projectId,
        projectRootPath: found.repo.rootPath
      )
      return workRemoteChatRow(found.chat, in: found.repo)
    }
    return syncService.localSession(id: session.id) ?? session
  }

  /// `replacesPages`: in place of what is pushed (a launch page that becomes
  /// its chat), so the list does not show in between.
  func openSession(_ row: TerminalSessionSummary, replacesPages: Bool = false) {
    let session = currentRow(row)
    func push(_ route: WorkSessionRoute) async {
      if replacesPages {
        await adeNextStep()
        adeWithoutAnimation {
          openRoute = route
          path = NavigationPath([route])
        }
      } else {
        await Task.yield()
        openRoute = route
        path.append(route)
      }
    }
    // A chat replaces a pushed launch page: the list pauses again under it.
    cloudLaunchPageOpen = false
    // A pending-sync row has no synced session yet: open the prompt recovery
    // sheet so the user can read, copy, or discard their saved prompt.
    if workIsPendingChatCreationSession(session) {
      pendingSyncPromptTarget = session
      return
    }
    // The saved copy of an ADE Cloud CLI or shell: read-only, never a terminal.
    if let copy = restingCloudSessionCopyRow(session: session, sessionId: session.id, laneId: session.laneId) {
      cloudSessionCopyRow = copy
      return
    }
    guard !navigationMutationPending else { return }
    // Wide display: the chat opens in the column beside the list instead of
    // over it. Another machine's terminal row is decided there.
    if duoLayout.isWide {
      if replacesPages, !path.isEmpty { path = NavigationPath() }
      duoSelectSession(session)
      return
    }
    // Another machine's CLI or shell row streams over that machine's light
    // link when it can. Otherwise that machine is focused first.
    if workIsRemoteMachineTerminalRow(session) {
      if let remote = remoteTerminalContextOrOpen(session: session, sessionId: session.id, laneId: session.laneId) {
        navigationMutationPending = true
        Task { @MainActor in
          await push(WorkSessionRoute(sessionId: session.id, remoteTerminal: remote))
          navigationMutationPending = false
        }
      }
      return
    }
    navigationMutationPending = true
    clearWokeMarkerOnVisit(session)
    ChatOpenCloseTiming.openTapped(sessionId: session.id)
    // A row from another machine opens through that machine.
    let remoteChat = syncService.otherCheckoutChatContext(sessionId: session.id, laneId: session.laneId)
    Task { @MainActor in
      await push(WorkSessionRoute(sessionId: session.id, remoteChat: remoteChat))
      navigationMutationPending = false
    }
  }

  @MainActor
  func handleRequestedWorkSessionNavigation() async {
    guard let request = syncService.requestedWorkSessionNavigation else { return }
    // Before the awaits below: start folding the chat's transcript in from
    // disk, so it is warm by the time the destination mounts rather than
    // starting its load there. Idempotent — the engine is created once, and
    // ContentView has usually asked for the same chat already.
    if let key = syncService.chatThreadKey(for: request.sessionId) {
      syncService.chatThreadRegistry.model(for: key)
    }
    // Same recovery ContentView does: an EXTERNAL link with no machine key
    // still has a session id, and the session id knows which machine owns it.
    // The request decides whether its session id may be used that way — this
    // handler also runs for the cold-launch restore, where resolving an owner
    // would turn a plain relaunch into a machine transition.
    // A resting DAEX Cloud chat opens directly from its saved copy without
    // prompting or waking its computer.
    let restingCloud = syncService.navigationMachineKey(
      rawMachineKey: request.accountMachineKey,
      sessionId: request.ownerResolutionSessionId
    ).map { syncService.isCloudMachineResting(accountMachineKey: $0) } ?? false
    if !restingCloud {
      guard await syncService.ensureAccountMachineForNavigation(for: request),
      syncService.requestedWorkSessionNavigation?.id == request.id else { return }
    }
    if request.origin == .external {
      await adeNextStep()
      guard syncService.requestedWorkSessionNavigation?.id == request.id else { return }
    }
    // Scoped links are machine-wide identities, not requests against whichever
    // project happens to own this mounted Work view. Leave the request intact
    // and hand it to Hub's roster resolver, including on a cold app launch
    // where ContentView's onChange may not observe the initial value.
    if syncService.navigationDestination(request) == .hub {
      adeWithoutAnimation { syncService.showProjectHub() }
      return
    }
    // A CLI or shell session on another machine (a Lanes dashboard row) opens
    // on that machine, never as a chat route: over its light link when it can,
    // else once that machine is focused (the open then asks again with the
    // session's own lane id).
    if let laneId = request.laneId, isWorkRemoteLaneId(laneId) {
      let row = mergedSessions.first(where: { $0.id == request.sessionId })
      let rosterChat = syncService.remoteMachineRosterChat(sessionId: request.sessionId)
      let isChat = row.map(isChatSession) ?? rosterChat?.isChatTool ?? true
      if !isChat {
        syncService.requestedWorkSessionNavigation = nil
        navigationMutationPending = false
        let session = row ?? rosterChat?.asTerminalSessionSummary(laneName: "")
        if let copy = restingCloudSessionCopyRow(session: session, sessionId: request.sessionId, laneId: laneId) {
          cloudSessionCopyRow = copy
          return
        }
        guard let remote = remoteTerminalContextOrOpen(
          session: session,
          sessionId: request.sessionId,
          laneId: laneId
        ) else { return }
        showLinkedPage(WorkSessionRoute(sessionId: request.sessionId, remoteTerminal: remote))
        return
      }
    }
    navigationMutationPending = false
    // A lane on another machine (the Lanes dashboard's chat rows, or a child or
    // parent on another machine / resting cloud computer) opens through that
    // machine, falling back to `machineFleet` when the chat isn't in the open
    // project's `workListRemoteChats`.
    let remoteChat = syncService.otherCheckoutChatContext(sessionId: request.sessionId, laneId: request.laneId)
    // A link to the chat already on screen is where the person is: opened
    // again, it would load again. One whose row this phone does not have is
    // opened, since its page may be saying that it can't be found.
    let isOnScreen = openRoute?.sessionId == request.sessionId
      && openRoute?.remoteChat == remoteChat
      && openRoute?.remoteTerminal == nil
      && duoComposeRoute == nil
      && path.count == (duoLayout.isWide ? 0 : 1)
      && (remoteChat != nil || syncService.localSession(id: request.sessionId) != nil)
    if !isOnScreen {
      showLinkedPage(WorkSessionRoute(sessionId: request.sessionId, remoteChat: remoteChat))
    } else if remoteChat == nil {
      // Work can be made with it (`WorkLaunchChat`), which saves nothing.
      syncService.persistOpenWorkSessionRoute(sessionId: request.sessionId)
    }
    // The chat is open: clear the request now, which also stops the outside-tap
    // watchdog. The acknowledgement below can take as long as the relay's
    // timeout, and holding the request across it let the watchdog close a chat
    // that had already opened.
    if syncService.requestedWorkSessionNavigation?.id == request.id {
      syncService.requestedWorkSessionNavigation = nil
    }
    await AccountService.shared.acknowledgeAttentionNavigation(
      request.attentionItemId
    )
  }

  /// A deep link is not a push the user made from the list: it IS the arrival,
  /// and there is no screen behind it to slide off. Animated, a notification
  /// tap showed the Work list and then slid the chat over it a frame or two
  /// later, which is the hop that read as "flashing through screens". The
  /// open chat, the stack and the launch flag all go in one update.
  @MainActor
  func showLinkedPage(_ route: WorkSessionRoute) {
    adeWithoutAnimation {
      openRoute = route
      if duoLayout.isWide {
        duoComposeRoute = nil
        path = NavigationPath()
      } else {
        path = NavigationPath([route])
      }
      cloudLaunchPageOpen = false
    }
  }

  /// The light-link context of another machine's CLI or shell row, or nil
  /// when that machine has to be focused first. `laneId` is the row's
  /// namespaced lane id; it names the machine.
  func remoteTerminalContext(
    for session: TerminalSessionSummary,
    laneId: String? = nil
  ) -> WorkRemoteTerminalContext? {
    guard let machineKey = workParseRemoteLaneId(laneId ?? session.laneId)?.machineKey else { return nil }
    return workRemoteTerminalContext(session: session, machineKey: machineKey, fleet: syncService.machineFleet)
  }

  /// The light-link context of a CLI session this phone just started on
  /// another machine. That machine's roster does not list the session yet, so
  /// the project is the checkout the start was sent to: the one the session's
  /// namespaced lane id names. Nil when that machine's link cannot stream
  /// terminals; the caller then uses the focus-and-open fallback.
  func startedRemoteTerminalContext(for session: TerminalSessionSummary) -> WorkRemoteTerminalContext? {
    if let listed = remoteTerminalContext(for: session) { return listed }
    guard let machineKey = workParseRemoteLaneId(session.laneId)?.machineKey,
          let repo = syncService.remoteLaneRepo(laneId: session.laneId),
          let connection = syncService.machineFleet?.connection(for: machineKey),
          connection.canStreamTerminals
    else { return nil }
    return WorkRemoteTerminalContext(
      machineKey: machineKey,
      projectId: repo.projectId,
      rootPath: repo.rootPath ?? "",
      session: session
    )
  }

  /// The saved CLI/shell row for a resting DAEX Cloud computer, or nil when
  /// the session is on a live computer (or non-cloud machine). Never wakes a
  /// sleeping cloud computer just to view a cached CLI/shell row.
  func restingCloudSessionCopyRow(
    session: TerminalSessionSummary?,
    sessionId: String,
    laneId: String
  ) -> CloudSessionRow? {
    if let copy = CloudAtRestStore.shared.session(rowId: sessionId) {
      return copy
    }
    guard let parsed = workParseRemoteLaneId(laneId),
          syncService.isCloudFleetMachineResting(parsed.machineKey)
    else { return nil }
    // Only CLI / shell rows (chats open their saved transcript directly).
    if let session, isChatSession(session) { return nil }
    guard let accountKey = syncService.cloudAccountMachineKey(fleetKey: parsed.machineKey) else { return nil }
    if let cached = CloudAtRestStore.shared.sessions(machineKey: accountKey).first(where: { $0.sessionId == sessionId }) {
      return cached
    }
    let toolType = session?.toolType
    return CloudSessionRow(
      machineKey: accountKey,
      sessionId: sessionId,
      kind: toolType == "shell" ? "shell" : "cli",
      title: session?.title,
      laneId: parsed.laneId,
      laneName: session?.laneName,
      toolType: toolType,
      projectKey: syncService.cloudProjectOrigin,
      parentChatId: nil,
      status: "exited",
      lastActivityAt: session?.lastActivityAt,
      lineCount: 0,
      updatedAt: Date().timeIntervalSince1970 * 1000
    )
  }

  /// The light-link context of another machine's CLI or shell row. When the
  /// link cannot stream it, this starts the focus-and-open fallback instead and
  /// returns nil, so the caller returns. A resting DAEX Cloud computer never
  /// wakes here: it opens its saved read-only copy instead.
  func remoteTerminalContextOrOpen(
    session: TerminalSessionSummary?,
    sessionId: String,
    laneId: String
  ) -> WorkRemoteTerminalContext? {
    if let session, let remote = remoteTerminalContext(for: session, laneId: laneId) {
      return remote
    }
    if let copy = restingCloudSessionCopyRow(session: session, sessionId: sessionId, laneId: laneId) {
      cloudSessionCopyRow = copy
      return nil
    }
    openRemoteMachineTerminal(sessionId: sessionId, laneId: laneId)
    return nil
  }

  /// Opens a CLI or shell session that lives on another machine.
  ///
  /// The fallback when that machine's light link cannot stream terminals
  /// (the link is down or its ADE is older). This focuses the
  /// session's machine, opens its checkout of the project there, and waits
  /// until that project is active with fresh work rows. Then it asks for the
  /// session through the ordinary navigation request, with the session's own
  /// lane id on that machine. Every step goes to the machine that the
  /// namespaced lane id names.
  @MainActor
  func openRemoteMachineTerminal(sessionId: String, laneId: String) {
    let machineKey = workParseRemoteLaneId(laneId)?.machineKey
    let entry = syncService.remoteMachineChat(sessionId: sessionId).flatMap { $0.machineKey == machineKey ? $0 : nil }
    openCheckout(ofLane: laneId, projectId: entry?.projectId) { plainLaneId in
      syncService.requestedWorkSessionNavigation = WorkSessionNavigationRequest(sessionId: sessionId, laneId: plainLaneId)
    }
  }

  /// Opens the checkout a namespaced lane is in on its own machine, waits until
  /// it is the open project with fresh work rows, and hands over the lane's own
  /// id there. `projectId` when the caller knows the checkout.
  @MainActor
  private func openCheckout(ofLane laneId: String, projectId: String?, then: @escaping @MainActor (String) -> Void) {
    guard !navigationMutationPending else { return }
    guard let lane = workParseRemoteLaneId(laneId) else { return }
    let machineKey = lane.machineKey
    // One of the focused computer's other checkouts opens there: its rows are
    // not on a light link that could stream them.
    let ownProjectId: String?
    do {
      ownProjectId = try projectId ?? syncService.laneRepo(laneId: laneId)?.projectId
    } catch {
      ADEHaptics.error()
      actionErrorMessage = error.localizedDescription
      return
    }
    let project = ownProjectId.flatMap { syncService.checkoutProject(machineKey: machineKey, projectId: $0) }
    guard let project else {
      ADEHaptics.error()
      actionErrorMessage = "That machine is not paired with this phone any more."
      return
    }
    // Blocks a second tap for the whole wait. A switch that starts shows the
    // Hub with its own connecting state at once.
    navigationMutationPending = true
    Task { @MainActor in
      defer { navigationMutationPending = false }
      let ready = await syncService.openProjectAndWait(project, onMachine: machineKey)
      guard ready else {
        ADEHaptics.error()
        let message: String
        // The machine is focused, but its project did not open: the Hub's
        // own wording for a failed activation.
        if syncService.focusedMachineKey == machineKey,
           case .failed(let reason) = hubChatActivationOutcome(
             projectName: project.displayName,
             isActiveProject: false,
             lastError: syncService.lastError,
             timedOut: false
           ) {
          message = reason
        } else {
          let machineName = machineKey == syncService.focusedMachineKey
            ? syncService.focusedMachineDisplayName
            : syncService.machineFleet?.machine(for: machineKey)?.name ?? "that machine"
          message = syncService.lastConnectAttemptFailure?.message
            ?? syncService.lastError
            ?? "Can’t reach \(machineName) right now."
        }
        // A switch that started shows the Hub in place of Work, so the Hub's
        // notice line carries the failure there.
        if syncService.shouldShowProjectHub {
          syncService.hubNotice = HubNotice(message: message)
        } else {
          actionErrorMessage = message
        }
        return
      }
      // The wait leaves the Hub open. Close it so the Work root opens what was
      // asked for.
      syncService.closeProjectHub()
      then(lane.laneId)
    }
  }

  @MainActor
  func handleRequestedWorkLaneNavigation(proxy: ScrollViewProxy) async {
    guard let request = syncService.requestedWorkLaneNavigation else { return }
    if request.startsChat {
      syncService.requestedWorkLaneNavigation = nil
      navigationMutationPending = false
      pushNewChatRoute(preferredLaneId: request.laneId)
      return
    }
    let sectionId = "lane:\(request.laneId)"

    navigationMutationPending = false
    path = NavigationPath()
    cloudLaunchPageOpen = false
    // Framing for this one navigation, not a new preference: marking it keeps
    // the reset below out of the project's persisted view state.
    if !workViewStateDeeplinkActive {
      workViewStateBeforeDeeplink = currentWorkViewState
    }
    workViewStateDeeplinkActive = true
    searchText = ""
    selectedLaneId = "all"
    selectedStatus = .all
    machineFilterStorage = ""
    sessionOrganizationRaw = WorkSessionOrganization.byLane.rawValue

    collapsedSectionIdsStorage = workSerializeCollapsedSectionIds(
      workCollapsedSectionIdsFramingLane(collapsedSectionIds, laneId: request.laneId)
    )

    if lanes.isEmpty || !lanes.contains(where: { $0.id == request.laneId }) {
      await reload(refreshRemote: syncService.canAskForLiveRequests() && syncService.projectHostIsLive)
    }
    scheduleSessionPresentationRebuild()

    // Let the context menu dismiss, the tab switch complete, and the by-lane
    // presentation render before asking the List to reveal the lane header.
    try? await Task.sleep(for: .milliseconds(650))
    // `try? await Task.sleep` returns (not throws) on cancellation, so a cancelled
    // handler could still scroll and clear the request — bail out explicitly.
    guard !Task.isCancelled else { return }
    guard syncService.requestedWorkLaneNavigation?.id == request.id else { return }

    // Every row of the lane may sit inside a Workstream Group (active, Working,
    // Snoozed, or Settled) or on the Snoozed/Settled shelf, leaving no `lane:`
    // section to scroll to. Prefer an awake/working Workstream Group first,
    // then ungrouped quiet shelves, then a quiet Workstream Group.
    let laneSection = sessionPresentation.sessionGroups.first { $0.id == sectionId || $0.listId == sectionId }
    var scrollTarget = laneSection?.listId ?? sectionId
    func openWorkStreamGroup(_ bucket: WorkStreamGroupBucket) async -> String? {
      collapsedSectionIdsStorage = workSerializeCollapsedSectionIds(
        workCollapsedSectionIdsOpeningGroup(collapsedSectionIds, bucket: bucket)
      )
      try? await Task.sleep(for: .milliseconds(100))
      guard !Task.isCancelled, syncService.requestedWorkLaneNavigation?.id == request.id else {
        return nil
      }
      return "work-group-section:\(bucket.canonicalKey)"
    }
    if laneSection == nil,
       let bucket = sessionPresentation.workStreamGroups.first(where: { bucket in
         !bucket.isQuiet && bucket.members.contains { $0.laneId == request.laneId }
       })
    {
      guard let target = await openWorkStreamGroup(bucket) else { return }
      scrollTarget = target
    } else if laneSection == nil,
              let shelf = workQuietShelfHoldingLane(sessionPresentation.sessionGroups, laneId: request.laneId)
    {
      collapsedSectionIdsStorage = workSerializeCollapsedSectionIds(
        workCollapsedSectionIdsOpeningQuietShelves(collapsedSectionIds)
      )
      scrollTarget = shelf.id
      // A short wait for the opened shelves' rows to lay out before the scroll.
      try? await Task.sleep(for: .milliseconds(100))
      guard !Task.isCancelled else { return }
      guard syncService.requestedWorkLaneNavigation?.id == request.id else { return }
    } else if laneSection == nil,
              let bucket = sessionPresentation.workStreamGroups.first(where: { bucket in
                bucket.members.contains { $0.laneId == request.laneId }
              })
    {
      // Every row of the lane moved into a quiet Workstream Group: open its
      // parent shelf, the group itself, and its quiet tails, then land on it.
      guard let target = await openWorkStreamGroup(bucket) else { return }
      scrollTarget = target
    }

    withAnimation(.snappy) {
      proxy.scrollTo(scrollTarget, anchor: .top)
    }
    syncService.requestedWorkLaneNavigation = nil
  }

  /// `place`: where the row was when its menu opened.
  func deleteChatSession(_ session: TerminalSessionSummary, at place: SyncPlace) {
    deleteChatSession(session, at: place, confirmed: false)
  }

  /// Asks first when the session's computer was deleted (no Recently deleted)
  /// or when this chat borrowed a DAEX Cloud computer that deleting it also deletes.
  private func asksBeforeDeleting(_ session: TerminalSessionSummary, at place: SyncPlace, confirmed: Bool) -> Bool {
    guard !confirmed else { return false }
    let deletedCopy = syncService.cloudSessionRest(session.id) == .deleted
    let hasBorrowed = !syncService.cloudBorrowedInstances(deletingChats: [session.id]).isEmpty
    guard deletedCopy || hasBorrowed else { return false }
    savedCopyDeleteTarget = WorkSessionTarget(session: session, place: place)
    return true
  }

  func deleteSavedCopy(_ target: WorkSessionTarget) {
    if isChatSession(target.session) {
      deleteChatSession(target.session, at: target.place, confirmed: true)
    } else {
      deleteWorkSession(target.session, at: target.place, confirmed: true)
    }
  }

  private func deleteChatSession(_ session: TerminalSessionSummary, at place: SyncPlace, confirmed: Bool) {
    // Deleting a pending-sync row cancels the queued creation locally.
    if workIsPendingChatCreationSession(session) {
      syncService.cancelPendingChatCreation(id: workPendingChatCreationCommandId(session))
      return
    }
    // A chat whose lane is still being set up: deleting it deletes the launch,
    // which removes the lane (branch + worktree) and the chat on the host.
    if discardPhoneRunLaunch(session) { return }
    if let launch = syncService.chatLaunchEntry(sessionId: session.id), isChatLaunchPending(launch.snapshot) {
      Task {
        do {
          try await syncService.cancelChatLaunch(launchId: launch.launchId)
        } catch {
          ADEHaptics.error()
          errorMessage = error.localizedDescription
        }
      }
      return
    }
    // A Lead's delete is also about its lanes and chats: its sheet asks which of them go.
    if !confirmed, let plan = leadDeletePlan(for: session, at: place) {
      leadDeletePlan = plan
      return
    }
    if asksBeforeDeleting(session, at: place, confirmed: confirmed) { return }
    let isDeletedCopy = syncService.cloudSessionRest(session.id) == .deleted
    Task {
      do {
        try await syncService.deleteChatSession(sessionId: session.id, at: place, permanent: confirmed && isDeletedCopy)
        setArchiveMarks([WorkSessionTarget(session: session, place: place)], archived: false)
        await reload(refreshRemote: true)
      } catch {
        ADEHaptics.error()
        errorMessage = error.localizedDescription
      }
    }
  }

  /// A start this phone runs is listed under its launch id, which no machine
  /// knows: Delete ends it as its card's Discard does (deleting nothing on
  /// the machine), and refuses while it runs, since its calls can't be
  /// taken back mid-way. False for any other row.
  private func discardPhoneRunLaunch(_ session: TerminalSessionSummary) -> Bool {
    guard let launch = syncService.chatLaunchEntry(sessionId: session.id), launch.snapshot.runByPhone else { return false }
    if !WorkPhoneLaunches.shared.discard(launchId: launch.launchId, store: syncService.chatLaunchStore) {
      ADEHaptics.error()
      actionErrorMessage = "It’s still starting."
    }
    return true
  }

  /// Delete a CLI or shell session. The host command already stops a live
  /// runtime first (`deleteTerminalSessionWithRuntimeCleanup`), so the same call
  /// serves both "Stop & delete" and "Delete session" — the label differs
  /// because the consequence does, not the transport.
  func deleteWorkSession(_ session: TerminalSessionSummary, at place: SyncPlace) {
    deleteWorkSession(session, at: place, confirmed: false)
  }

  private func deleteWorkSession(_ session: TerminalSessionSummary, at place: SyncPlace, confirmed: Bool) {
    if discardPhoneRunLaunch(session) { return }
    if asksBeforeDeleting(session, at: place, confirmed: confirmed) { return }
    let isDeletedCopy = syncService.cloudSessionRest(session.id) == .deleted
    Task {
      do {
        try await syncService.deleteWorkSession(sessionId: session.id, at: place, permanent: confirmed && isDeletedCopy)
        await reload(refreshRemote: true)
      } catch {
        ADEHaptics.error()
        actionErrorMessage = error.localizedDescription
      }
    }
  }

  // MARK: - Lane submenu actions
  //
  // The lane half of a session row's long-press menu. Every command here is one
  // the Lanes tab already sends; nothing new reaches the host from this menu.

  func startChatInLane(_ lane: LaneSummary) {
    // The new-chat page starts in the open project on this computer, so a lane
    // of its other checkout opens that one first, as "Run on" does there.
    if let remote = workParseRemoteLaneId(lane.id), remote.machineKey == syncService.focusedMachineKey {
      do {
        if let checkout = try syncService.laneRepo(laneId: lane.id) {
          openCheckout(ofLane: lane.id, projectId: checkout.projectId) { plainLaneId in
            syncService.requestedWorkLaneNavigation = WorkLaneNavigationRequest(laneId: plainLaneId, startsChat: true)
          }
          return
        }
      } catch {
        // Two copies list the lane: the open project's Primary is neither.
        ADEHaptics.error()
        actionErrorMessage = error.localizedDescription
        return
      }
    }
    pushNewChatRoute(preferredLaneId: lane.id)
  }

  func openLaneInWeb(_ lane: LaneSummary) {
    let pullRequest = pullRequests.first(where: { $0.laneId == lane.id })
    let target = syncService.laneDeeplinkTarget(laneId: lane.id)
    let link = LaneDeeplinkHelpers.laneLink(
      laneId: target.laneId,
      envelope: LaneDeeplinkHelpers.envelope(lane: lane, pullRequest: pullRequest),
      ownership: target.ownership,
      form: .https
    )
    guard let url = workWebClientURL(for: link) else { return }
    UIApplication.shared.open(url)
  }

  func generateSessionNames(_ session: TerminalSessionSummary, fields: [String]) {
    Task {
      do {
        if let reason = try await syncService.regenerateChatSessionMetadata(sessionId: session.id, fields: fields) {
          ADEHaptics.error()
          actionErrorMessage = "Generate name failed: \(reason)"
        }
      } catch {
        ADEHaptics.error()
        actionErrorMessage = error.localizedDescription
      }
    }
  }

  func copyLaneLink(_ lane: LaneSummary) {
    let pullRequest = pullRequests.first(where: { $0.laneId == lane.id })
    let target = syncService.laneDeeplinkTarget(laneId: lane.id)
    UIPasteboard.general.string = LaneDeeplinkHelpers.laneLink(
      laneId: target.laneId,
      envelope: LaneDeeplinkHelpers.envelope(lane: lane, pullRequest: pullRequest),
      ownership: target.ownership,
      form: .ade
    )
  }

  /// The cross-machine form: a branch link identifies work by repo and branch,
  /// so it resolves on any machine that has the repo. It needs an owner/name,
  /// which only a known PR carries here — without one, desktop falls back to the
  /// lane link rather than copying nothing, and so does this.
  func copyLaneBranchLink(_ lane: LaneSummary) {
    let branch = normalizedPrBranchName(lane.branchRef)
      .trimmingCharacters(in: .whitespacesAndNewlines)
    let pullRequest = pullRequests.first(where: { $0.laneId == lane.id })
    guard !branch.isEmpty,
          let owner = pullRequest?.repoOwner, !owner.isEmpty,
          let name = pullRequest?.repoName, !name.isEmpty else {
      copyLaneLink(lane)
      return
    }
    UIPasteboard.general.string = LaneDeeplinkHelpers.branchLink(
      repoOwner: owner,
      repoName: name,
      branch: branch
    )
  }

  func copyLaneLinearLink(_ lane: LaneSummary) {
    guard let url = primaryLaneLinearIssue(for: lane)?.url, !url.isEmpty else { return }
    UIPasteboard.general.string = url
  }

  func copyLaneBranchName(_ lane: LaneSummary) {
    UIPasteboard.general.string = normalizedPrBranchName(lane.branchRef)
  }

  func setLaneEmoji(_ lane: LaneSummary, _ emoji: String?) {
    Task {
      do {
        try await syncService.updateLaneAppearance(lane.id, emoji: .some(emoji))
        await reload(refreshRemote: true)
      } catch {
        ADEHaptics.error()
        actionErrorMessage = SyncUserFacingError.message(for: error)
      }
    }
  }

  /// The computer says first whether the branch can have a new name: one that
  /// is on GitHub or has a pull request can't.
  func askRenameBranch(_ lane: LaneSummary) {
    Task { @MainActor in
      do {
        let place = try syncService.place(ofLane: lane.id)
        let check = try await syncService.renameLaneBranch(lane.id, to: nil, at: place)
        if !sayBranchStays(check) {
          menuQuestion = .renameBranch(lane, branch: normalizedPrBranchName(check.branchRef), place: place)
        }
      } catch {
        sayRenameFailed(error)
      }
    }
  }

  func renameBranch(_ lane: LaneSummary, to name: String, at place: SyncPlace) {
    Task { @MainActor in
      do {
        let result = try await syncService.renameLaneBranch(lane.id, to: name, at: place)
        if !sayBranchStays(result) { await reload(refreshRemote: true) }
      } catch {
        sayRenameFailed(error)
      }
    }
  }

  private func sayBranchStays(_ result: LaneBranchRename) -> Bool {
    guard let reason = result.blocked else { return false }
    ADEHaptics.warning()
    CloudLaneActions.shared.toast = ADEToastMessage(
      text: "Can’t rename \(normalizedPrBranchName(result.branchRef))", kind: .failure, detail: reason
    )
    return true
  }

  private func sayRenameFailed(_ error: Error) {
    ADEHaptics.error()
    CloudLaneActions.shared.toast = ADEToastMessage(
      text: "Couldn’t rename the branch", kind: .failure, detail: SyncUserFacingError.message(for: error)
    )
  }

  func copyLanePath(_ lane: LaneSummary) {
    UIPasteboard.general.string = lane.worktreePath
  }

  /// An empty string clears the colour: `lanes.updateAppearance` reads "" as
  /// "unset", which is the same contract the Lanes tab's swatch row uses.
  func setLaneColor(_ lane: LaneSummary, hex: String?) {
    Task {
      do {
        try await syncService.updateLaneAppearance(lane.id, color: hex ?? "")
        await reload(refreshRemote: true)
      } catch {
        ADEHaptics.error()
        actionErrorMessage = error.localizedDescription
      }
    }
  }

  func wakeLaneComputer(_ lane: LaneSummary) {
    guard let fleetKey = cloudLaneFleetKey(lane.id, sync: syncService) else { return }
    wakeCloudLaneComputer(fleetKey: fleetKey, sync: syncService)
  }

  /// Deletes a lane on its own DAEX Cloud computer, awake or asleep; its sheet asks first.
  func deleteCloudLane(_ lane: LaneSummary) {
    guard let target = cloudLaneDeleteTarget(laneId: lane.id, laneName: lane.name, sync: syncService, onDeleted: {
      await reload(refreshRemote: true)
    }) else { return }
    CloudLaneActions.shared.delete(target, fromMenu: true)
  }

  /// Presents the Lanes tab's own manage sheet rather than a Work-local copy, so
  /// rename / archive / delete cannot drift between the two surfaces. The
  /// snapshot it needs carries runtime state the Work projection does not hold,
  /// so it is fetched on demand; the sheet only appears once it resolves.
  func manageLane(_ lane: LaneSummary) {
    // A lane whose ADE Cloud computer is asleep: its computer's page, from
    // the account, with no wake.
    if laneRestsOnCloud(lane.id, sync: syncService) {
      if let instanceId = cloudLaneComputer(lane.id, sync: syncService)?.id {
        CloudLaneActions.shared.manageComputer(instanceId: instanceId, fromMenu: true)
      } else {
        actionErrorMessage = "\(Brand.name) can't find this lane's computer on your account right now. Try again in a moment."
      }
      return
    }
    Task { @MainActor in
      // Context-menu actions fire before iOS finishes dismissing the menu.
      // Presenting a sheet into that dismissal drops it silently.
      try? await Task.sleep(for: .milliseconds(450))
      do {
        let resolved = try await syncService.manageLaneSnapshots(of: lane.id)
        guard let resolved else {
          actionErrorMessage = "That lane is no longer on this machine."
          return
        }
        manageLaneSnapshots = resolved.snapshots
        manageLaneTarget = resolved.target
      } catch {
        ADEHaptics.error()
        actionErrorMessage = error.localizedDescription
      }
    }
  }

  @MainActor
  func stopRuntime(_ session: TerminalSessionSummary) async {
    defer { stopRuntimeTarget = nil }
    do {
      guard !isChatSession(session) else { return }
      try await syncService.stopWorkRuntime(sessionId: session.id)
      await reload(refreshRemote: true)
    } catch {
      errorMessage = error.localizedDescription
    }
  }

  func makeOptimisticSession(for summary: AgentChatSessionSummary) -> TerminalSessionSummary {
    let lane = lanes.first(where: { $0.id == summary.laneId })
    return TerminalSessionSummary(
      id: summary.sessionId,
      laneId: summary.laneId,
      laneName: lane?.name ?? summary.laneId,
      ptyId: nil,
      tracked: true,
      pinned: false,
      manuallyNamed: nil,
      goal: summary.goal,
      toolType: toolTypeForProvider(summary.provider),
      title: summary.title ?? defaultWorkChatTitle(provider: summary.provider),
      status: summary.endedAt == nil ? "running" : "completed",
      startedAt: summary.startedAt,
      endedAt: summary.endedAt,
      exitCode: nil,
      transcriptPath: "",
      headShaStart: nil,
      headShaEnd: nil,
      lastOutputPreview: summary.lastOutputPreview,
      summary: summary.summary,
      runtimeState: normalizedRuntimeState(for: summary),
      resumeCommand: nil,
      resumeMetadata: nil,
      chatIdleSinceAt: summary.idleSinceAt,
      cursorCloudAgentId: summary.cursorCloudAgentId,
      cursorRuntime: summary.cursorRuntime
    )
  }

}

private func cliProviderForTerminalSession(_ session: TerminalSessionSummary) -> String {
  if let provider = session.resumeMetadata?.provider, !provider.isEmpty {
    return provider
  }
  let toolType = (session.toolType ?? "").lowercased()
  if toolType.hasPrefix("claude") { return "claude" }
  if toolType.hasPrefix("codex") { return "codex" }
  if toolType.hasPrefix("cursor") { return "cursor" }
  if toolType.hasPrefix("droid") { return "droid" }
  if toolType.hasPrefix("muse") { return "muse" }
  if toolType.hasPrefix("opencode") { return "opencode" }
  if toolType.hasPrefix("qwen") { return "qwen" }
  if toolType.hasPrefix("kimi") { return "kimi" }
  if toolType.hasPrefix("grok") { return "grok" }
  if toolType.hasPrefix("copilot") { return "copilot" }
  if toolType.hasPrefix("devin") { return "devin" }
  if toolType.hasPrefix("antigravity") { return "antigravity" }
  return "shell"
}

/// Lower rank = higher priority. Selected lane > priority lanes (live /
/// awaiting-input) > everything else, so reduced-mode prefix(6) keeps the
/// most user-visible refreshes instead of dropping them.
fileprivate func laneRefreshPriorityRank(
  laneId: String,
  selectedLaneId: String,
  priorityLaneIds: Set<String>
) -> Int {
  if selectedLaneId != "all" && laneId == selectedLaneId { return 0 }
  if priorityLaneIds.contains(laneId) { return 1 }
  return 2
}

/// How often the Work list refreshes every lane's chat summaries even when no
/// session row changed (summary-only changes: model, mode, identity).
let workChatSummaryFullSweepInterval: TimeInterval = 60

/// Fingerprint of each lane's session rows, over the fields a chat summary
/// reflects. Streaming output changes `lastOutputPreview`, so a live lane
/// still refreshes on the normal cadence.
func workLaneSessionSignatures(_ sessions: [TerminalSessionSummary]) -> [String: Int] {
  var hashers: [String: Hasher] = [:]
  for session in sessions.sorted(by: { $0.id < $1.id }) {
    var hasher = hashers[session.laneId] ?? Hasher()
    hasher.combine(session.id)
    hasher.combine(session.title)
    hasher.combine(session.status)
    hasher.combine(session.lastActivityAt)
    hasher.combine(session.endedAt)
    hasher.combine(session.archivedAt)
    hasher.combine(session.settledAt)
    hasher.combine(session.settleOverride)
    hasher.combine(session.attentionRequestedAt)
    hasher.combine(session.activityStatusChangedAt)
    hasher.combine(session.lastTurnFailedAt)
    hasher.combine(session.snoozedUntil)
    hasher.combine(session.wokeAt)
    hasher.combine(session.pinned)
    hasher.combine(session.lastOutputPreview)
    hashers[session.laneId] = hasher
  }
  return hashers.mapValues { $0.finalize() }
}

/// Lanes to refresh on a CRDT tick: rows changed, lane is new, or a chat
/// session in it has no summary yet.
func workLanesNeedingSummaryRefresh(
  signatures: [String: Int],
  previous: [String: Int],
  sessions: [TerminalSessionSummary],
  summaries: [String: AgentChatSessionSummary]
) -> Set<String> {
  var lanes = Set(signatures.compactMap { laneId, signature in
    previous[laneId] == signature ? nil : laneId
  })
  for session in sessions where session.archivedAt == nil && summaries[session.id] == nil
    && isChatSession(session) {
    lanes.insert(session.laneId)
  }
  return lanes
}

// MARK: - Session menu: tag, restart, hand off

extension WorkRootListScreen {
  /// Desktop "Set tag…": prefill with the current tag.
  func beginSetTag(_ session: TerminalSessionSummary) {
    tagText = session.claudeTag ?? ""
    tagTarget = session
  }

  func submitTag(_ session: TerminalSessionSummary, tag: String) {
    Task {
      do {
        try await syncService.setChatSessionTag(sessionId: session.id, tag: tag)
        ADEHaptics.success()
      } catch {
        ADEHaptics.error()
        actionErrorMessage = error.localizedDescription
      }
    }
  }

  /// Desktop `restartAgentSession`: try without stopping, and only after the
  /// host says a turn is running ask before retrying with `stopFirst`.
  func restartAgentSession(_ session: TerminalSessionSummary, stopFirst: Bool) {
    Task {
      do {
        _ = try await syncService.restartChatSession(sessionId: session.id, stopFirst: stopFirst)
        ADEHaptics.success()
      } catch {
        if !stopFirst, error.localizedDescription.range(of: "turn is running", options: .caseInsensitive) != nil {
          restartStopTurnTarget = session
          return
        }
        ADEHaptics.error()
        actionErrorMessage = "Couldn’t restart the agent session. \(error.localizedDescription)"
      }
    }
  }

  func handoffSubject(for session: TerminalSessionSummary) -> WorkSessionHandoffSubject {
    let summary = chatSummaries[session.id]
    let provider = summary?.provider
      ?? workChatProviderFamilyFromToolType(session.toolType)
      ?? "claude"
    return WorkSessionHandoffSubject(
      sessionId: session.id,
      laneId: session.laneId,
      title: (summary?.title ?? session.title).trimmingCharacters(in: .whitespacesAndNewlines),
      provider: provider,
      modelId: summary?.modelId ?? summary?.model ?? "",
      reasoningEffort: summary?.reasoningEffort ?? "",
      fastMode: summary?.fastMode == true,
      fastModeAllowed: summary?.effectiveFastModeAllowed ?? true
    )
  }

  func handleSessionHandoff(_ session: TerminalSessionSummary, intent: WorkSessionHandoffIntent) {
    switch intent {
    case .local:
      let subject = handoffSubject(for: session)
      guard syncService.cloudSessionRest(session.id) != nil else {
        localHandoffSubject = subject
        return
      }
      // Its computer writes the brief, so it wakes first.
      Task {
        do {
          try await syncService.wakeCloudComputerForChat(sessionId: session.id)
          localHandoffSubject = subject
        } catch {
          ADEHaptics.error()
          actionErrorMessage = error.localizedDescription
        }
      }
    case .auto:
      autoHandoffSubject = handoffSubject(for: session)
    case .remote:
      // A chat whose ADE Cloud computer sleeps or was deleted: its computer
      // wakes first, or the next message continues it on a new one.
      if !syncService.crossMachineHandoffAvailable(sessionId: session.id),
         let resting = workCloudRestingMoveTarget(session: session, title: session.title, sync: syncService) {
        cloudRestingMoveTarget = resting
        return
      }
      let subject = handoffSubject(for: session)
      let summary = chatSummaries[session.id]
      let canonicalState = workCanonicalSessionState(session: session, summary: summary)
      let canonical = canonicalState.restingOnPrWatch ? CanonicalSessionPhase.ready : canonicalState.phase
      crossMachineHandoffTarget = WorkCrossMachineHandoffTarget(
        sessionId: subject.sessionId,
        laneId: subject.laneId,
        title: subject.title,
        provider: subject.provider,
        modelId: subject.modelId,
        reasoningEffort: subject.reasoningEffort,
        runtimeMode: summary.map(workInitialRuntimeMode) ?? "",
        busy: canonical == .running || canonical == .starting,
        fastMode: summary?.fastMode == true,
        fastModeAllowed: summary?.effectiveFastModeAllowed ?? true
      )
    case .removeAuto:
      let ids = autoHandoffRuleIdsBySession[session.id] ?? []
      Task {
        var remaining = ids
        do {
          for id in ids {
            try await syncService.deleteAutomationRule(id: id, forSessionId: session.id)
            remaining.removeAll { $0 == id }
          }
          autoHandoffRuleIdsBySession[session.id] = []
          ADEHaptics.success()
        } catch {
          // Keep only what is actually left, so a retry doesn't re-delete
          // rules that are already gone.
          autoHandoffRuleIdsBySession[session.id] = remaining
          ADEHaptics.error()
          actionErrorMessage = error.localizedDescription
        }
      }
    case .keepHere:
      runCrossMachineHandoffMenuAction(session, failure: "Couldn't keep the chat here") {
        try await syncService.cancelCrossMachineHandoff(sourceSessionId: session.id)
      }
    case .retryMove:
      // The same move again (same handoff id): the brain reconciles it through
      // the destination's record and never starts a second chat.
      runCrossMachineHandoffMenuAction(session, failure: "Couldn't retry the move") {
        try await syncService.retryCrossMachineHandoff(sourceSessionId: session.id)
      }
    case .dismissMove:
      runCrossMachineHandoffMenuAction(session, failure: "Couldn't dismiss the move") {
        try await syncService.cancelCrossMachineHandoff(sourceSessionId: session.id)
      }
    case .openDestination:
      if let record = chatSummaries[session.id]?.crossMachineHandoff ?? session.crossMachineHandoff {
        syncService.openCrossMachineHandoffDestination(record)
      }
    }
  }

  /// Runs one move command from the row menu, folds the record it answered
  /// with into the row at once, then re-reads the chat's summary so the row
  /// and an open chat agree with the brain.
  private func runCrossMachineHandoffMenuAction(
    _ session: TerminalSessionSummary,
    failure: String,
    _ operation: @escaping @MainActor () async throws -> AgentChatCrossMachineHandoffRecord?
  ) {
    Task { @MainActor in
      do {
        let record = try await operation()
        ADEHaptics.success()
        if let record, !record.handoffId.isEmpty, var summary = chatSummaries[session.id] {
          summary.crossMachineHandoff = AgentChatCrossMachineHandoffRecord.pickNewer(
            current: summary.crossMachineHandoff,
            incoming: record
          )
          if summary != chatSummaries[session.id] { chatSummaries[session.id] = summary }
        }
        syncService.applyCrossMachineHandoffActionResult(record, sessionId: session.id)
        if syncService.supportsChatRemoteAction("chat.getSummary", sessionId: session.id),
           let fetched = try? await syncService.fetchChatSummary(sessionId: session.id) {
          if fetched != chatSummaries[session.id] { chatSummaries[session.id] = fetched }
          syncService.cacheChatSummary(fetched)
        }
      } catch {
        ADEHaptics.error()
        actionErrorMessage = "\(failure): \(error.localizedDescription)"
      }
    }
  }

  /// Which chats already carry auto-handoff rules. Rules live on the brain
  /// that owns the chat, so the listed chats are grouped by their command
  /// scope (this project, another project, another machine) and each scope is
  /// read once, through the same routing the editor uses. A scope that can't
  /// list rules, or whose read fails, keeps what the map already had for its
  /// chats, so the menu falls back to "Auto handoff…" and the editor does its
  /// own authoritative read.
  func refreshAutoHandoffRuleIds() async {
    var chatsByScope: [String: [String]] = [:]
    for session in sessions where isChatSession(session) {
      let scope = syncService.chatCommandScope(for: session.id)
      chatsByScope["\(scope.projectId ?? "")|\(scope.rootPath ?? "")", default: []].append(session.id)
    }
    var next = autoHandoffRuleIdsBySession
    for sessionIds in chatsByScope.values {
      guard let representative = sessionIds.first,
            syncService.autoHandoffRulesAvailable(sessionId: representative),
            let rules = try? await syncService.listAutomationRules(forSessionId: representative)
      else { continue }
      let members = Set(sessionIds)
      var found: [String: [String]] = [:]
      for rule in rules where rule.handoffAction != nil {
        guard let sessionId = rule.scope?.sessionId, members.contains(sessionId) else { continue }
        found[sessionId, default: []].append(rule.id)
      }
      for sessionId in sessionIds {
        next[sessionId] = found[sessionId] ?? []
      }
    }
    if next != autoHandoffRuleIdsBySession { autoHandoffRuleIdsBySession = next }
  }
}

/// Immutable value snapshot captured on `@MainActor` before handing all pre-merge
/// passes and presentation grouping to `Task.detached(priority: .utility)`.
struct WorkRootPresentationBuildInput: @unchecked Sendable {
  var localSessions: [TerminalSessionSummary]
  var localLanes: [LaneSummary]
  var localArchivedLanes: [LaneSummary]
  var localChatSummaries: [String: AgentChatSessionSummary]
  var syncChatSummaryCache: [String: AgentChatSessionSummary]
  var activeRoster: RemoteRosterProject?
  var focusedMachineKey: String? = nil
  /// Where the open project's rows are, for the archive marks.
  var openPlace: SyncPlace? = nil
  var focusedListed: Bool
  var remoteMachineRepos: [WorkRemoteMachineRepo]
  var activeLaunches: [ChatLaunchEntry]
  var sideChatPointerOverrides: [String: SyncSideChatPointer]
  var knownSideChatSessionIds: Set<String>
  var knownIdentitySessionIds: Set<String> = []
  var deletingLaneIds: Set<String>
  var focusedRosterLive: Bool
  var pullRequests: [PullRequestListItem]
  var githubPrs: [GitHubPrListItem]
  var optimisticSessions: [String: TerminalSessionSummary]
  var includeFocusedOptimistic: Bool
  var pendingCreationOptimisticSessions: [String: TerminalSessionSummary]
  var archivedSessionIdsStorage: String
  var selectedStatus: WorkSessionStatusFilter
  var selectedLaneId: String
  var machineFilterStorage: String
  var machineFilterOptions: [WorkMachineFilterOption]
  var searchText: String
  var terminalBuffers: [String: String]
  var organization: WorkSessionOrganization
  var pinnedLaneIds: LanePins
  var foldBusyLanes: Bool
  var laneReturnState: WorkLaneReturnState
  var workGroupReturnState: WorkLaneReturnState = .empty
  /// First-seen stable `startedAt` latched per roster-projected session id
  /// when an older host omits `RemoteRosterChat.startedAt`.
  var rosterStartedAtBySessionId: [String: String] = [:]
  var seenAtBySessionIdOverride: [String: Date]? = nil
  /// Deleted while their DAEX Cloud computer rested (`cloudDeletesToHide`).
  var hiddenSessionIds: Set<String> = []
}

extension WorkRootPresentationBuildInput {
  /// The list before its screen exists (`WorkListMemory.readForFirstFrame`):
  /// the phone's rows under the saved filters. The screen's own build, with
  /// what only it holds, follows.
  @MainActor
  init(
    firstFrameOf rows: SyncService.WorkListProjection,
    chats: [String: AgentChatSessionSummary],
    sync: SyncService,
    view: WorkProjectViewState
  ) {
    let inputs = WorkRootSyncInputs(sync, fleet: sync.machineFleet, listVisible: true)
    let project = sync.activeProject
    let roster = project.flatMap { sync.rosterProject(for: $0) }
    let defaults = UserDefaults.standard
    self.init(
      localSessions: rows.sessions,
      localLanes: rows.lanes,
      localArchivedLanes: rows.archivedLanes,
      localChatSummaries: chats,
      syncChatSummaryCache: sync.chatSummaryCache,
      activeRoster: roster,
      focusedMachineKey: sync.focusedMachineKey,
      openPlace: sync.openProjectPlace,
      focusedListed: inputs.primaryListsWork,
      remoteMachineRepos: inputs.remoteMachineReposProjectId == project?.id ? inputs.remoteMachineRepos : [],
      activeLaunches: inputs.primaryListsWork ? sync.activeProjectChatLaunches() : [],
      sideChatPointerOverrides: sync.sideChatPointerOverrides,
      knownSideChatSessionIds: sync.knownSideChatSessionIds,
      knownIdentitySessionIds: sync.knownIdentitySessionIds,
      deletingLaneIds: sync.pendingLaneDeletionIds,
      focusedRosterLive: roster != nil && inputs.primaryListsWork && sync.presentedLink.showsLive
        && (sync.rosterLiveOnConnection || sync.presentedLink == .resuming),
      pullRequests: rows.pullRequests,
      githubPrs: sync.laneGithubPrItems,
      optimisticSessions: [:],
      includeFocusedOptimistic: false,
      pendingCreationOptimisticSessions: [:],
      archivedSessionIdsStorage: defaults.string(forKey: "ade.work.archivedSessionIds") ?? "",
      selectedStatus: WorkSessionStatusFilter(rawValue: view.statusFilter) ?? .all,
      selectedLaneId: view.laneFilter,
      machineFilterStorage: view.machineFilter,
      machineFilterOptions: inputs.machineFilterOptions,
      searchText: view.searchText,
      terminalBuffers: [:],
      organization: WorkSessionOrganization(rawValue: view.organization) ?? .byLane,
      pinnedLaneIds: LanePins(storage: defaults.string(forKey: "ade.lanes.pinnedIds") ?? ""),
      foldBusyLanes: view.foldBusyLanes,
      laneReturnState: .empty,
      hiddenSessionIds: sync.cloudDeletesToHide()
    )
  }
}

struct WorkRootPreparedPresentationResult: @unchecked Sendable {
  let presentation: WorkRootSessionPresentation
  let remoteChats: [String: SyncRemoteMachineChat]
  let startedElsewhereIds: [String]
  let effectiveChatSummaries: [String: AgentChatSessionSummary]
  let rosterStartedAtBySessionId: [String: String]
}

/// Runs the full Work list pre-merge pipeline (`overlayActiveProjectRoster`,
/// `workMergeRemoteMachineRows`, `workOverlayChatLaunches`, `workApplySideChats`,
/// `workFileSessionsWithoutLane`, `resolvedWorkArchivedSessionIds`, filter/search
/// indexing, `WorkSeenStore.load()`) plus `buildWorkRootSessionPresentation` off
/// `@MainActor`, keeping main-thread rebuild setup O(1).
func workPrepareAndBuildRootSessionPresentation(
  input: WorkRootPresentationBuildInput
) -> WorkRootPreparedPresentationResult {
  var chatSummariesSnapshot = input.localChatSummaries
  let knownChatSummaries = input.syncChatSummaryCache.merging(chatSummariesSnapshot) { _, current in current }
  var identitySessionIds = input.knownIdentitySessionIds
  identitySessionIds.formUnion(knownChatSummaries.compactMap { sessionId, summary in
    guard let identityKey = summary.identityKey?.trimmingCharacters(in: .whitespacesAndNewlines),
          !identityKey.isEmpty else { return nil }
    return sessionId
  })
  var identityDescendantAdded = true
  while identityDescendantAdded {
    identityDescendantAdded = false
    for session in input.localSessions {
      guard let parentId = session.chatSessionId?.trimmingCharacters(in: .whitespacesAndNewlines),
            !parentId.isEmpty,
            identitySessionIds.contains(parentId) else { continue }
      if identitySessionIds.insert(session.id).inserted {
        identityDescendantAdded = true
      }
    }
  }

  let activeRosterProjection = overlayActiveProjectRoster(
    localSessions: input.localSessions,
    localLanes: input.localLanes,
    roster: input.activeRoster,
    identitySessionIds: identitySessionIds
  )
  let remoteMerge = workMergeRemoteMachineRows(
    sessions: input.focusedListed ? activeRosterProjection.sessions : [],
    lanes: input.focusedListed ? activeRosterProjection.lanes : [],
    archivedLanes: input.focusedListed ? input.localArchivedLanes : [],
    remote: input.remoteMachineRepos,
    focused: input.activeRoster,
    focusedMachineKey: input.focusedMachineKey
  )
  var optimisticSessions = input.optimisticSessions
  let startedElsewhere = optimisticSessions.keys.filter { remoteMerge.remoteChats[$0] != nil }
  if !startedElsewhere.isEmpty {
    for sessionId in startedElsewhere {
      optimisticSessions[sessionId] = nil
      chatSummariesSnapshot[sessionId] = nil
    }
  }
  // Index live roster rows so `sessionsSnapshot` can backfill live roster
  // metadata (`startedAt`, `launchedBySessionId`, `nextWakeAt`,
  // `awaitingOwnWorkAt`, `turnOpenWorkCount`, `currentTurnStartedAt`) directly
  // onto `TerminalSessionSummary` without injecting stale `syncChatSummaryCache`
  // entries into `chatSummariesSnapshot`.
  let openProjectChatsById = Dictionary(
    (input.activeRoster?.chats ?? []).map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first }
  )
  var rosterChatsById = openProjectChatsById
  for repo in input.remoteMachineRepos {
    for chat in repo.chats where rosterChatsById[chat.id] == nil {
      rosterChatsById[chat.id] = chat
    }
  }
  let launchProjection = workOverlayChatLaunches(
    sessions: remoteMerge.sessions,
    lanes: remoteMerge.lanes,
    launches: input.activeLaunches
  )
  let sideChatSessions = workApplySideChats(
    sessions: launchProjection.sessions,
    chatSummaries: knownChatSummaries,
    rosterPointers: workRosterSideChatPointers(input.activeRoster),
    overrides: input.sideChatPointerOverrides,
    knownSideChatIds: input.knownSideChatSessionIds
  )
  let laneFiling = workFileSessionsWithoutLane(
    sessions: sideChatSessions,
    lanes: launchProjection.lanes,
    rosterLanes: input.activeRoster?.lanes.map { $0.asLaneSummary() } ?? [],
    archivedLanes: input.localArchivedLanes,
    deletingLaneIds: input.deletingLaneIds,
    focusedRosterLive: input.focusedRosterLive
  )
  var nextRosterStartedAtBySessionId: [String: String] = [:]
  var effectiveChatSummaries = chatSummariesSnapshot
  let sessionsSnapshot: [TerminalSessionSummary] = laneFiling.sessions.compactMap { rawSession in
    guard !input.hiddenSessionIds.contains(rawSession.id) else { return nil }
    var session = rawSession
    let liveSummary = chatSummariesSnapshot[session.id]
    let knownSummary = liveSummary ?? knownChatSummaries[session.id]
    let rosterChat = rosterChatsById[session.id]
    if session.isRosterProjected {
      // Keep `startedAt` stable across messages for Created-mode sort order:
      // prefer authoritative host `startedAt`, then cached summary, then the
      // latched first-seen timestamp for older hosts; preserve `""` when empty.
      let stableStartedAt = nonEmptyTrimmed(rosterChat?.startedAt)
        ?? nonEmptyTrimmed(knownSummary?.startedAt)
        ?? nonEmptyTrimmed(input.rosterStartedAtBySessionId[session.id])
        ?? nonEmptyTrimmed(session.startedAt)
      if let stableStartedAt {
        session.startedAt = stableStartedAt
        nextRosterStartedAtBySessionId[session.id] = stableStartedAt
      }
    } else if session.startedAt.isEmpty,
              let stableStartedAt = nonEmptyTrimmed(rosterChat?.startedAt)
                ?? nonEmptyTrimmed(knownSummary?.startedAt) {
      session.startedAt = stableStartedAt
    }
    // The database has no place for whether a person took a peer over, so the
    // open project's roster says it, about the same parent.
    if session.reportingTakenOver == nil, !isWorkRemoteLaneId(session.laneId),
       let listed = openProjectChatsById[session.id],
       let parentId = nonEmptyTrimmed(session.orchestrationParentSessionId ?? knownSummary?.orchestrationParentSessionId),
       parentId == nonEmptyTrimmed(listed.orchestrationParentSessionId) {
      session.reportingTakenOver = listed.reportingTakenOver
    }
    if session.launchedBySessionId == nil,
       let value = nonEmptyTrimmed(rosterChat?.launchedBySessionId)
         ?? nonEmptyTrimmed(knownSummary?.launchedBySessionId) {
      session.launchedBySessionId = value
    }
    if let rosterChat {
      // Live turn state applies only while running (never `.awaiting`).
      // Prefer live roster fields and fall back only to a fresh `liveSummary`
      // — never stale `syncChatSummaryCache` — so omitted live fields cannot
      // revive cleared wakes, coordinator verdicts, or stale turn counts.
      let liveTurn = rosterChat.status == .running
      if let value = nonEmptyTrimmed(rosterChat.nextWakeAt) {
        session.nextWakeAt = value
      } else if rosterChat.status == .ended {
        session.nextWakeAt = nil
      } else if session.nextWakeAt == nil, let value = nonEmptyTrimmed(liveSummary?.nextWakeAt) {
        session.nextWakeAt = value
      }
      if let value = nonEmptyTrimmed(rosterChat.awaitingOwnWorkAt) {
        session.awaitingOwnWorkAt = value
      } else if rosterChat.status != .idle {
        session.awaitingOwnWorkAt = nil
      } else if session.awaitingOwnWorkAt == nil, let value = nonEmptyTrimmed(liveSummary?.awaitingOwnWorkAt) {
        session.awaitingOwnWorkAt = value
      }
      let previousSessionTurnStart = nonEmptyTrimmed(session.currentTurnStartedAt)
      let rosterTurnStart = nonEmptyTrimmed(rosterChat.currentTurnStartedAt)
      let liveSummaryTurnStart = nonEmptyTrimmed(liveSummary?.currentTurnStartedAt)
      if let rosterTurnStart {
        if let previousSessionTurnStart, previousSessionTurnStart != rosterTurnStart {
          session.turnOpenWorkCount = nil
        }
        session.currentTurnStartedAt = rosterTurnStart
      } else if !liveTurn {
        session.currentTurnStartedAt = nil
      } else if session.currentTurnStartedAt == nil, let liveSummaryTurnStart {
        session.currentTurnStartedAt = liveSummaryTurnStart
      }
      let liveSummarySameTurn = rosterTurnStart == nil
        || liveSummaryTurnStart == nil
        || rosterTurnStart == liveSummaryTurnStart
      if let value = rosterChat.turnOpenWorkCount {
        session.turnOpenWorkCount = value
      } else if !liveTurn {
        session.turnOpenWorkCount = nil
      } else if session.turnOpenWorkCount == nil, liveSummarySameTurn, let value = liveSummary?.turnOpenWorkCount {
        session.turnOpenWorkCount = value
      }
      // Reconcile the derived `effectiveChatSummaries` copy too so downstream
      // consumers that read `summary?.X ?? session.X` (turn-stall, wake, Jev
      // coordinator, timers, row cards) never observe stale `listChatSessions`
      // values overriding live roster transitions.
      if var reconciledSummary = liveSummary {
        if !session.startedAt.isEmpty, nonEmptyTrimmed(rosterChat.startedAt) != nil {
          reconciledSummary.startedAt = session.startedAt
        }
        if reconciledSummary.launchedBySessionId == nil, let launchedBy = session.launchedBySessionId {
          reconciledSummary.launchedBySessionId = launchedBy
        }
        reconciledSummary.nextWakeAt = session.nextWakeAt
        reconciledSummary.awaitingOwnWorkAt = session.awaitingOwnWorkAt
        reconciledSummary.currentTurnStartedAt = session.currentTurnStartedAt
        reconciledSummary.turnOpenWorkCount = session.turnOpenWorkCount
        if let rosterActivity = nonEmptyTrimmed(rosterChat.lifecycleUpdatedAt)
          ?? nonEmptyTrimmed(session.lastActivityAt) {
          let summaryDate = workParsedDate(reconciledSummary.lastActivityAt)
          let rosterDate = workParsedDate(rosterActivity)
          if summaryDate == nil || (rosterDate != nil && rosterDate! > summaryDate!) {
            reconciledSummary.lastActivityAt = rosterActivity
          }
        }
        effectiveChatSummaries[session.id] = reconciledSummary
      }
    } else if let liveSummary {
      if session.nextWakeAt == nil, let value = nonEmptyTrimmed(liveSummary.nextWakeAt) {
        session.nextWakeAt = value
      }
      if session.awaitingOwnWorkAt == nil, let value = nonEmptyTrimmed(liveSummary.awaitingOwnWorkAt) {
        session.awaitingOwnWorkAt = value
      }
      if session.turnOpenWorkCount == nil, let value = liveSummary.turnOpenWorkCount {
        session.turnOpenWorkCount = value
      }
      if session.currentTurnStartedAt == nil, let value = nonEmptyTrimmed(liveSummary.currentTurnStartedAt) {
        session.currentTurnStartedAt = value
      }
    }
    return session
  }
  let lanesSnapshot = laneFiling.lanes.filter { !input.deletingLaneIds.contains($0.id) }
  let archivedLanesSnapshot = laneFiling.archivedLanes
  let baseOptimistic = input.includeFocusedOptimistic ? optimisticSessions : [:]
  let optimisticSessionsSnapshot = baseOptimistic.merging(input.pendingCreationOptimisticSessions) { current, _ in current }
  let archivedSessionIdsSnapshot = resolvedWorkArchivedSessionIds(
    localStorage: input.archivedSessionIdsStorage,
    chatSummaries: effectiveChatSummaries,
    sessions: sessionsSnapshot + Array(optimisticSessionsSnapshot.values),
    openPlace: input.openPlace
  )
  let machineFilterSnapshot = workExpandMachineFilter(
    workParseMachineFilter(input.machineFilterStorage),
    options: input.machineFilterOptions
  )
  let outputSearchBySessionId = workSessionOutputSearchIndexBySessionId(
    buffers: input.terminalBuffers
  )
  let seenAtSnapshot = input.seenAtBySessionIdOverride ?? WorkSeenStore.load()

  var presentation = buildWorkRootSessionPresentation(
    sessions: sessionsSnapshot,
    optimisticSessions: optimisticSessionsSnapshot,
    chatSummaries: effectiveChatSummaries,
    archivedSessionIds: archivedSessionIdsSnapshot,
    selectedStatus: input.selectedStatus,
    selectedLaneId: input.selectedLaneId,
    machineFilter: machineFilterSnapshot,
    searchText: input.searchText,
    outputSearchBySessionId: outputSearchBySessionId,
    organization: input.organization,
    orderedLanes: lanesSnapshot,
    archivedLanes: archivedLanesSnapshot,
    pullRequests: input.pullRequests,
    githubPrs: input.githubPrs,
    deletingLaneIds: input.deletingLaneIds,
    pinnedLaneIds: input.pinnedLaneIds,
    foldBusyLanes: input.foldBusyLanes,
    seenAtBySessionId: seenAtSnapshot,
    laneReturnState: input.laneReturnState,
    workGroupReturnState: input.workGroupReturnState,
    focusedMachineKey: input.focusedMachineKey,
    sharedChatIds: remoteMerge.sharedChatIds
  )
  presentation.sharedChatIds = remoteMerge.sharedChatIds
  for chat in input.activeRoster?.chats ?? [] where effectiveChatSummaries[chat.id] == nil {
    presentation.savedModelById[chat.id] = chat.model
  }
  return WorkRootPreparedPresentationResult(
    presentation: presentation,
    remoteChats: remoteMerge.remoteChats,
    startedElsewhereIds: startedElsewhere,
    effectiveChatSummaries: effectiveChatSummaries,
    rosterStartedAtBySessionId: nextRosterStartedAtBySessionId
  )
}

/// Hard cap on simultaneous `listChatSessions` RPCs per summary refresh tick.
let workChatSummaryRefreshMaxConcurrency = 4

/// Executes per-lane summary fetches over unique `laneIds` (preserving order)
/// with at most `maxConcurrent` in-flight tasks at once.
func workFetchLaneChatSummariesBounded(
  laneIds: [String],
  maxConcurrent: Int = workChatSummaryRefreshMaxConcurrency,
  fetch: @escaping @Sendable (String) async -> [(String, AgentChatSessionSummary)]
) async -> [String: AgentChatSessionSummary] {
  var uniqueLaneIds: [String] = []
  uniqueLaneIds.reserveCapacity(laneIds.count)
  var seen = Set<String>()
  for laneId in laneIds where seen.insert(laneId).inserted {
    uniqueLaneIds.append(laneId)
  }
  guard !uniqueLaneIds.isEmpty else { return [:] }
  let limit = max(1, min(maxConcurrent, uniqueLaneIds.count))
  var updated: [String: AgentChatSessionSummary] = [:]

  await withTaskGroup(of: [(String, AgentChatSessionSummary)].self) { group in
    var nextIndex = 0
    while nextIndex < limit {
      let laneId = uniqueLaneIds[nextIndex]
      nextIndex += 1
      group.addTask {
        guard !Task.isCancelled else { return [] }
        return await fetch(laneId)
      }
    }
    for await pairs in group {
      for (sessionId, summary) in pairs {
        updated[sessionId] = summary
      }
      if !Task.isCancelled, nextIndex < uniqueLaneIds.count {
        let laneId = uniqueLaneIds[nextIndex]
        nextIndex += 1
        group.addTask {
          guard !Task.isCancelled else { return [] }
          return await fetch(laneId)
        }
      }
    }
  }
  return updated
}
