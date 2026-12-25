import SwiftUI
import UIKit

/// What a lane's page draws from `SyncService`, narrowed so a publish that
/// changes none of it does not draw the page again.
struct LaneDetailInputs: Equatable {
  /// Moves when the phone's saved copy of this lane may have changed. The
  /// per-lane part keeps the page from reading again for an unrelated lane;
  /// the global one still catches broad triggers (CRR-synced lanes, PR and
  /// linear rows, project-scope changes).
  var revision = ""
  /// The actions are drawn as usable. One tapped while the link is coming
  /// back after a return to the app waits for it.
  var canRunLiveActions = false
  /// The lane's computer can be asked now: a change to true reads it again.
  var canAskComputer = false
  /// Why there may be nothing to show: offline, unpaired, or a failed sync.
  var problem: LaneEmptyStatePresentation?
  /// The lane's own computer is another one, and it is away.
  var offlineLine: String?
  var supportsBranchDiff = false
  /// The lane's share sheet target, when the phone may share it: any lane
  /// (the main checkout too, marked `isPrimary`), not archived, on a
  /// computer that takes shares.
  var shareTarget: LaneShareTarget?
  var isShared = false

  @MainActor
  init(lane: LaneSummary, sync: SyncService) {
    let status = sync.status(for: .lanes)
    func allowed(_ connectionState: RemoteConnectionState, fleet isFleetMachineLive: (String) -> Bool) -> Bool {
      laneAllowsLiveActions(
        laneId: lane.id,
        focusedConnectionState: connectionState,
        focusedLaneStatus: status,
        focusedMachineKey: sync.focusedMachineKey,
        isFleetMachineLive: isFleetMachineLive
      )
    }
    revision = "\(sync.laneDetailProjectionRevision)-\(sync.laneDetailRevisions[lane.id] ?? 0)"
    canRunLiveActions = allowed(sync.presentedConnectionState) { sync.machineFleet?.isLive($0) == true }
    canAskComputer = allowed(sync.connectionState) { sync.machineFleet?.hasLink($0) == true }
    let isOnLiveFleetMachine = workParseRemoteLaneId(lane.id).map { remote in
      remote.machineKey != sync.focusedMachineKey && sync.machineFleet?.isLive(remote.machineKey) == true
    } ?? false
    problem = laneDetailEmptyState(
      connectionState: sync.presentedConnectionState,
      laneStatus: status,
      hasHostProfile: sync.activeHostProfile != nil,
      hasLiveFleetMachine: isOnLiveFleetMachine
    )
    if let name = laneOfflineComputerName(lane.id, sync: sync) {
      offlineLine = "\(name) is offline. Its lane is shown as last reported and cannot be acted on."
      problem = LaneEmptyStatePresentation(
        symbol: "wifi.slash",
        title: "\(name) is offline",
        message: "This phone has no saved Git state for the lane yet.",
        actionTitle: nil,
        action: nil
      )
    }
    supportsBranchDiff = sync.supportsBranchDiff
    if sync.canShareLane(lane, focusedLive: canRunLiveActions),
       let target = sync.laneShareTarget(laneId: lane.id, laneName: lane.displayName, isPrimary: lane.laneType == "primary") {
      shareTarget = target
      isShared = LaneShareStatusStore.shared.shares(laneId: target.laneId, on: target.machine, sync: sync).contains(where: \.isLive)
    }
  }
}

/// The other computer a lane is on, once it no longer counts as online. Nil for
/// a DAEX Cloud computer: its lines say what it does.
@MainActor
private func laneOfflineComputerName(_ laneId: String, sync: SyncService) -> String? {
  guard let machineKey = workParseRemoteLaneId(laneId)?.machineKey,
        machineKey != sync.focusedMachineKey, !sync.isCloudFleetKey(machineKey),
        let fleet = sync.machineFleet, fleet.hasReadPairings else { return nil }
  let machine = fleet.machine(for: machineKey)
  guard machine?.rowState.countsOnline != true else { return nil }
  return machine?.name ?? "This computer"
}

/// One lane's page: a thin shell that turns `SyncService`'s publishes into
/// `LaneDetailInputs`; the page behind it is a `SteadyView` on them (the Lanes
/// tab's pattern). Behind another tab it stays on what it drew last.
struct LaneDetailScreen: View {
  private struct Shown {
    let snapshot: LaneListSnapshot
    let siblings: [LaneListSnapshot]
    let inputs: LaneDetailInputs
  }

  @ObservedObject private var syncPublishes = SyncMenuSafePublisher.shared
  @Environment(\.tabIsActive) private var tabIsActive
  @State private var lastDrawn = LastDrawn<Shown>()
  @State private var steady = SteadyViewHolder<LaneDetailContent>()

  let laneId: String
  let initialSnapshot: LaneListSnapshot
  let allLaneSnapshots: [LaneListSnapshot]
  let transitionNamespace: Namespace.ID?
  let initialPage: LaneDetailPage
  /// False when the screen is a split column's detail: there is nothing to go
  /// back to in that column.
  let showsBackButton: Bool
  /// Shown inside another surface (the Work tools pane) rather than as a
  /// screen of its own: it must not hide the root tab bar around it.
  let embedded: Bool
  /// The machine the lane lives on, for the Duo's subtitle and dashboard.
  let machineName: String?
  /// Set by the host after "Wake and move" on the lane at rest: the move
  /// sheet opens once the lane's chats are read.
  @Binding var moveAfterWake: Bool
  /// Which page shows and which file is open, when the host remembers them.
  let page: Binding<LaneDetailPage>?
  let openDiff: Binding<LaneDiffRequest?>?
  /// The host shows the open file as a page of its own stack.
  let pushesDiff: Bool
  let onRefreshRoot: @MainActor () async -> Void

  init(
    laneId: String,
    initialSnapshot: LaneListSnapshot,
    allLaneSnapshots: [LaneListSnapshot],
    transitionNamespace: Namespace.ID? = nil,
    initialPage: LaneDetailPage = .overview,
    showsBackButton: Bool = true,
    embedded: Bool = false,
    machineName: String? = nil,
    moveAfterWake: Binding<Bool> = .constant(false),
    page: Binding<LaneDetailPage>? = nil,
    openDiff: Binding<LaneDiffRequest?>? = nil,
    pushesDiff: Bool = false,
    onRefreshRoot: @escaping @MainActor () async -> Void
  ) {
    self.laneId = laneId
    self.initialSnapshot = initialSnapshot
    self.allLaneSnapshots = allLaneSnapshots
    self.transitionNamespace = transitionNamespace
    self.initialPage = initialPage
    self.showsBackButton = showsBackButton
    self.embedded = embedded
    self.machineName = machineName
    _moveAfterWake = moveAfterWake
    self.page = page
    self.openDiff = openDiff
    self.pushesDiff = pushesDiff
    self.onRefreshRoot = onRefreshRoot
  }

  private var shown: Shown {
    if !tabIsActive, let last = lastDrawn.value, last.snapshot.lane.id == laneId { return last }
    let snapshot = allLaneSnapshots.first { $0.lane.id == laneId } ?? initialSnapshot
    let next = Shown(
      snapshot: snapshot,
      siblings: allLaneSnapshots,
      inputs: LaneDetailInputs(lane: snapshot.lane, sync: syncPublishes.service)
    )
    lastDrawn.value = next
    return next
  }

  var body: some View {
    let sync = syncPublishes.service
    let shown = self.shown
    steady(LaneDetailContent(
      sync: sync,
      snapshot: shown.snapshot,
      allLaneSnapshots: shown.siblings,
      transitionNamespace: transitionNamespace,
      startsOnGit: embedded || initialPage == .git,
      embedded: embedded,
      machineName: machineName,
      moveAfterWake: $moveAfterWake,
      page: page,
      openDiff: openDiff,
      pushesDiff: pushesDiff,
      onRefreshRoot: onRefreshRoot,
      inputs: shown.inputs
    ))
    // The page's state belongs to one lane.
    .id(shown.snapshot.lane.id)
    .modifier(LanePresence(laneId: openDiff == nil ? laneId : nil, sync: sync))
  }
}

/// Tells other devices the lane is open here, for as long as it is on screen.
/// The Lanes tab does this for its own lane: a page pushed over the lane's
/// would otherwise close it and open it again.
private struct LanePresence: ViewModifier {
  let laneId: String?
  let sync: SyncService

  func body(content: Content) -> some View {
    content
      .onAppear {
        if let laneId { sync.announceLaneOpen(laneId: laneId) }
      }
      .onDisappear {
        if let laneId { sync.releaseLaneOpen(laneId: laneId) }
      }
  }
}

private struct LaneDetailContent: View, Equatable {
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @State private var dismiss = SteadyDismiss()
  /// Deliberately not observed: what the page draws arrives in `inputs`.
  let sync: SyncService
  let snapshot: LaneListSnapshot
  let allLaneSnapshots: [LaneListSnapshot]
  let transitionNamespace: Namespace.ID?
  let embedded: Bool
  let machineName: String?
  @Binding var moveAfterWake: Bool
  let page: Binding<LaneDetailPage>?
  let openDiff: Binding<LaneDiffRequest?>?
  let pushesDiff: Bool
  let onRefreshRoot: @MainActor () async -> Void
  let inputs: LaneDetailInputs
  /// What the bindings held when the host drew this page. A binding always
  /// reads the newest value, so two of them never compare as different.
  private let givenPage: LaneDetailPage?
  private let givenDiff: LaneDiffRequest?
  private let givenMoveAfterWake: Bool

  @State private var model: LaneDetailModel
  @State private var ownPage: LaneDetailPage
  @State private var ownDiff: LaneDiffRequest?
  @State private var managePresented = false
  @State private var showBranchPicker = false
  @State private var pendingGitConfirmation: LaneGitConfirmation?
  @State private var openCommit: GitCommitSummary?
  @State private var newLaneWithChangesPresented = false
  @State private var movePresented = false
  /// Field diagnostics: this screen's open-to-ready timings.
  @State private var openTiming = ScreenOpenTiming()

  private var laneId: String { snapshot.lane.id }

  init(
    sync: SyncService,
    snapshot: LaneListSnapshot,
    allLaneSnapshots: [LaneListSnapshot],
    transitionNamespace: Namespace.ID?,
    startsOnGit: Bool,
    embedded: Bool,
    machineName: String?,
    moveAfterWake: Binding<Bool>,
    page: Binding<LaneDetailPage>?,
    openDiff: Binding<LaneDiffRequest?>?,
    pushesDiff: Bool,
    onRefreshRoot: @escaping @MainActor () async -> Void,
    inputs: LaneDetailInputs
  ) {
    self.sync = sync
    self.snapshot = snapshot
    self.allLaneSnapshots = allLaneSnapshots
    self.transitionNamespace = transitionNamespace
    self.embedded = embedded
    self.machineName = machineName
    _moveAfterWake = moveAfterWake
    self.page = page
    self.openDiff = openDiff
    self.pushesDiff = pushesDiff
    self.onRefreshRoot = onRefreshRoot
    self.inputs = inputs
    givenPage = page?.wrappedValue
    givenDiff = openDiff?.wrappedValue
    givenMoveAfterWake = moveAfterWake.wrappedValue
    _model = State(initialValue: LaneDetailModel.remembered(
      laneId: snapshot.lane.id,
      surface: embedded ? "tools" : openDiff == nil ? "sheet" : "page",
      sync: sync
    ))
    _ownPage = State(initialValue: startsOnGit ? .git : .overview)
  }

  nonisolated static func == (lhs: LaneDetailContent, rhs: LaneDetailContent) -> Bool {
    lhs.inputs == rhs.inputs
      && lhs.snapshot == rhs.snapshot
      && lhs.allLaneSnapshots == rhs.allLaneSnapshots
      && lhs.machineName == rhs.machineName
      && lhs.pushesDiff == rhs.pushesDiff
      && lhs.givenPage == rhs.givenPage
      && lhs.givenDiff == rhs.givenDiff
      && lhs.givenMoveAfterWake == rhs.givenMoveAfterWake
  }

  private var canRunLiveActions: Bool { inputs.canRunLiveActions }

  /// The lane as it was last read, with this phone's own changes over it.
  private var currentSnapshot: LaneListSnapshot {
    var shown = model.detail.map { detail in
      LaneListSnapshot(
        lane: detail.lane,
        runtime: detail.runtime,
        conflictStatus: detail.conflictStatus,
        stateSnapshot: detail.stateSnapshot
      )
    } ?? snapshot
    shown.lane = LaneEdits.shared.applied(to: shown.lane)
    return shown
  }

  /// Why the page has nothing to show. Nil while it is still finding out.
  private var problem: LaneEmptyStatePresentation? {
    guard model.detail == nil else { return nil }
    return inputs.problem ?? model.readError.map { message in
      LaneEmptyStatePresentation(
        symbol: "exclamationmark.triangle.fill",
        title: "Couldn’t load this lane",
        message: message,
        actionTitle: "Retry",
        action: .retry
      )
    }
  }

  private var shownPage: Binding<LaneDetailPage> { page ?? $ownPage }
  private var shownDiff: Binding<LaneDiffRequest?> { openDiff ?? $ownDiff }
  /// The file drawn over the git list, in this same page.
  private var inlineDiff: LaneDiffRequest? { pushesDiff ? nil : shownDiff.wrappedValue }

  var body: some View {
    // One design on every display: the header over Overview | Git, the
    // controls in the toolbar (the edge bar held landscape on the Duo, the
    // navigation bar on a phone), pushed on a phone and a split's detail on
    // the inner display and an iPad.
    layout
      .fills(dismiss)
      .safeAreaInset(edge: .top, spacing: 0) {
        if let line = inputs.offlineLine, !embedded {
          ADESettingsNotice(message: line, tone: .neutral)
            .padding(.horizontal, 16)
            .padding(.vertical, 6)
            .background(ADEColor.pageBackground)
        }
      }
      .adeNavigationZoomTransition(id: transitionNamespace == nil ? nil : "lane-container-\(laneId)", in: transitionNamespace)
      .adeAnalyticsScreen(.laneDetail)
      .adeToast($model.toast)
      .onAppear {
        ScrollDiagnostics.shared.enter(.laneDetail)
        openTiming.opened()
        if model.detail != nil { openTiming.mark("laneDetail.content") }
      }
      .onDisappear { ScrollDiagnostics.shared.leave(.laneDetail) }
      .onChange(of: model.detail != nil) { _, loaded in
        if loaded { openTiming.mark("laneDetail.content") }
      }
      .modifier(LaneDetailReads(laneId: laneId, sync: sync, model: model, inputs: inputs) {
        openTiming.mark("laneDetail.fresh")
      })
      .modifier(LaneDetailPresentations { self })
  }

  /// The page's reads, only in the tab on screen. The tab is read here, so a
  /// switch runs these and does not draw the page again.
  private struct LaneDetailReads: ViewModifier {
    let laneId: String
    let sync: SyncService
    let model: LaneDetailModel
    let inputs: LaneDetailInputs
    let onFresh: () -> Void
    @Environment(\.tabIsActive) private var tabIsActive

    func body(content: Content) -> some View {
      let readsBranch = inputs.canAskComputer && inputs.supportsBranchDiff && model.detail != nil
      content
        // "Share lane…" or "Manage sharing…": the lane machine's list, read at most once a minute.
        .laneShareStatusRefresh(laneId: tabIsActive ? laneId : nil, sync: sync)
        // On opening, on coming back to the tab, and when the computer can be
        // asked again.
        .activeTabTask(id: inputs.canAskComputer) { canAsk in
          await model.readPhone()
          guard canAsk, !Task.isCancelled else { return }
          await model.refresh()
          onFresh()
        }
        .onChange(of: inputs.revision) { _, _ in model.phoneCopyChanged() }
        .activeTabTask(id: readsBranch ? model.branchKey : nil) { _ in
          await model.readBranchChanges()
        }
    }
  }

  /// The sheets and alerts. A modifier so the body's type stays small enough
  /// to type-check quickly.
  ///
  /// It holds a closure, not the page: SwiftUI compares a page with its `==`,
  /// which leaves out its `@State`, and would skip the sheet that opened.
  private struct LaneDetailPresentations: ViewModifier {
    let page: () -> LaneDetailContent

    func body(content: Content) -> some View {
      page().presentations(content)
    }
  }

  private func presentations<Content: View>(_ content: Content) -> some View {
    content
      .alert(item: $pendingGitConfirmation) { confirmation in
        Alert(
          title: Text(confirmation.title),
          message: Text(confirmation.message),
          primaryButton: .destructive(Text(confirmation.confirmTitle)) { performConfirmed(confirmation) },
          secondaryButton: .cancel()
        )
      }
      .sheet(isPresented: $managePresented) {
        LaneManageSheet(
          snapshot: currentSnapshot,
          allLaneSnapshots: allLaneSnapshots,
          onDeleted: {
            dismiss()
            // SyncService refreshes once its retained host cleanup finishes;
            // starting another snapshot request here would duplicate that work.
          },
          onRenamed: { await refreshAll() },
          onChange: { change in
            LaneEdits.shared.perform(change) {
              await refreshAll() && sync.canSendLiveCommand(targetProjectId: nil, laneId: laneId)
            } failed: { toast in
              model.toast = toast
            }
          }
        ) {
          await refreshAll()
        }
      }
      .sheet(item: $openCommit) { commit in
        LaneCommitFilesSheet(laneId: laneId, commit: commit, model: model)
      }
      .sheet(item: $model.authProblem) { problem in
        LaneGitHubAuthSheet(message: problem.message) { await model.refresh() }
      }
      .sheet(isPresented: $movePresented) {
        LaneMoveSheet(source: laneMoveSource(
          laneId: laneId,
          // The primary lane is the main checkout in every screen's copy.
          laneName: currentSnapshot.lane.displayName,
          machineName: machineName,
          sessions: model.detail?.sessions ?? [],
          chats: model.detail?.chatSessions ?? [],
          sync: sync
        ))
      }
      // "Wake and move" on the lane at rest: the computer is up, so the move
      // sheet opens once the lane's chats are read.
      .onChange(of: model.detail != nil && moveAfterWake, initial: true) { _, ready in
        guard ready else { return }
        moveAfterWake = false
        if !laneMoveChats(model.detail?.chatSessions ?? []).isEmpty {
          movePresented = true
        }
      }
      .sheet(isPresented: $showBranchPicker) {
        if let detail = model.detail {
          LaneBranchPickerSheet(
            laneId: laneId,
            branchRef: detail.lane.branchRef,
            onComplete: { await model.refresh(afterChange: true) }
          )
        }
      }
      .sheet(isPresented: $newLaneWithChangesPresented) {
        newLaneWithChangesSheet
      }
  }

  /// After a change that a sheet made. Says whether the page read it back.
  @discardableResult
  private func refreshAll() async -> Bool {
    let isRead = await model.refresh(afterChange: true)
    await onRefreshRoot()
    return isRead
  }

  // MARK: - Layout

  private var pullRequest: PullRequestListItem? {
    model.pullRequests.first { $0.state == "open" || $0.state == "draft" } ?? model.pullRequests.first
  }

  private var canCreatePullRequest: Bool {
    canRunLiveActions && currentSnapshot.lane.laneType != "primary" && currentSnapshot.lane.archivedAt == nil
  }

  private func createPullRequest() {
    sync.requestedPrNavigation = PrNavigationRequest(createLaneId: laneId)
  }

  /// `LaneDuoDetailLayout` over this screen's state: the dashboard, and the
  /// git column.
  private var layout: some View {
    let shown = currentSnapshot
    return LaneDuoDetailLayout(
      snapshot: shown,
      machineName: machineName,
      pullRequest: pullRequest,
      canCreatePullRequest: canCreatePullRequest,
      onOpenPullRequest: openPullRequest,
      onCreatePullRequest: createPullRequest,
      onRefresh: { Task { await model.refresh(asked: true) } },
      onOpenFiles: { Task { await openFiles() } },
      onManage: { managePresented = true },
      onCopyLaneLink: copyLaneLink,
      onCopyBranchLink: copyBranchLink,
      // A lane moves only with its chats, so a lane with none has no item.
      onMove: canRunLiveActions && !laneMoveChats(model.detail?.chatSessions ?? []).isEmpty ? { movePresented = true } : nil,
      onShare: inputs.shareTarget.map { target in { LaneSharePresenter.shared.present(target, fromMenu: true) } },
      isShared: inputs.isShared,
      gitOnly: embedded,
      forcesGit: inlineDiff != nil,
      page: shownPage
    ) {
      LaneDuoDashboard(
        snapshot: shown,
        detail: model.detail,
        machineName: machineName,
        pullRequests: model.pullRequests,
        canCreatePullRequest: canCreatePullRequest,
        onOpenPullRequest: openPullRequest,
        onCreatePullRequest: createPullRequest,
        onOpenChat: { chat in
          sync.requestedWorkSessionNavigation = WorkSessionNavigationRequest(sessionId: chat.sessionId, laneId: laneId)
        },
        isLoading: model.detail == nil && problem == nil
      )
      .frame(maxWidth: 800)
      .frame(maxWidth: .infinity)
      .refreshable { await model.refresh(asked: true) }
    } git: {
      // The git list stays under an open file, so it is where it was left.
      ZStack {
        gitColumn
          .allowsHitTesting(inlineDiff == nil)
          .accessibilityHidden(inlineDiff != nil)
        if let inlineDiff {
          LaneDiffScreen(request: inlineDiff, inline: true) {
            withAnimation(diffAnimation) { shownDiff.wrappedValue = nil }
            LaneDiffModel.forget(inlineDiff, scope: sync.screenScope)
          }
          .id(inlineDiff.id)
          .transition(.move(edge: .trailing).combined(with: .opacity))
        }
      }
    }
  }

  @ViewBuilder
  private var gitColumn: some View {
    if let detail = model.detail {
      VStack(spacing: 10) {
        if let conflict = detail.conflictState, conflict.inProgress {
          LaneConflictCard(
            conflict: conflict,
            canAct: canRunLiveActions && model.busyAction == nil,
            busyAction: model.busyAction,
            onContinue: { continueConflict(conflict) },
            onAbort: { abortConflict(conflict) }
          )
          .padding(.horizontal, 16)
          .frame(maxWidth: 800)
          .frame(maxWidth: .infinity)
        }
        gitActionsPane(detail: detail)
          .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
          .refreshable { await model.refresh(asked: true) }
      }
    } else if let problem {
      ScrollView {
        ADEEmptyStateView(symbol: problem.symbol, title: problem.title, message: problem.message) {
          if let actionTitle = problem.actionTitle, let action = problem.action {
            Button(actionTitle) { handleNoticeAction(action) }
              .buttonStyle(ADEKitButtonStyle(prominent: true))
          }
        }
        .padding(EdgeInsets(top: 4, leading: 16, bottom: 16, trailing: 16))
        .frame(maxWidth: 800)
        .frame(maxWidth: .infinity)
      }
      .scrollBounceBehavior(.basedOnSize)
    } else {
      LaneGitPlaceholder()
    }
  }

  private var diffAnimation: Animation? {
    reduceMotion ? nil : .spring(response: 0.35, dampingFraction: 0.86)
  }

  private func openDiff(_ request: LaneDiffRequest) {
    if pushesDiff {
      shownDiff.wrappedValue = request
    } else {
      withAnimation(diffAnimation) { shownDiff.wrappedValue = request }
    }
  }

  private func openFileDiff(_ path: String, mode: String) {
    openDiff(LaneDiffRequest(
      laneId: laneId,
      path: path,
      mode: mode,
      compareRef: nil,
      compareTo: nil,
      title: (path as NSString).lastPathComponent
    ))
  }

  private func gitActionsPane(detail: LaneDetailPayload) -> some View {
    LaneDetailGitActionsPane(
      snapshot: currentSnapshot,
      detail: detail,
      linkedPullRequests: model.pullRequests,
      canRunLiveActions: canRunLiveActions,
      busyAction: model.busyAction,
      commitMessage: $model.commitMessage,
      amendCommit: $model.amendCommit,
      stashMessage: $model.stashMessage,
      onRefresh: { Task { await model.refresh(asked: true) } },
      onCommit: {
        withAnimation(ADEMotion.quick(reduceMotion: reduceMotion)) {
          model.commit(refreshRoot: onRefreshRoot)
        }
      },
      onPull: { mode in
        run("pull", failure: "Couldn’t pull") { try await sync.syncGit(laneId: laneId, mode: mode) }
      },
      onPush: { force in
        run(force ? "force push" : "push", failure: "Couldn’t push") {
          try await sync.pushGit(laneId: laneId, forceWithLease: force)
        }
      },
      onFetch: {
        run("fetch", failure: "Couldn’t fetch") { try await sync.fetchGit(laneId: laneId) }
      },
      onStageFile: { file in
        move(.stage([file.path]), failure: "Couldn’t stage the file") {
          try await sync.stageFile(laneId: laneId, path: file.path)
        }
      },
      onUnstageFile: { file in
        move(.unstage([file.path]), failure: "Couldn’t unstage the file") {
          try await sync.unstageFile(laneId: laneId, path: file.path)
        }
      },
      onDiscardFile: { file in
        move(.discard([file.path]), failure: "Couldn’t discard the changes", refreshesRoot: true) {
          try await sync.discardFile(laneId: laneId, path: file.path)
        }
      },
      onRestoreStaged: { file in
        move(.restoreStaged([file.path]), failure: "Couldn’t discard the changes", refreshesRoot: true) {
          try await sync.restoreStagedFile(laneId: laneId, path: file.path)
        }
      },
      onStageAll: {
        let paths = (detail.diffChanges?.unstaged ?? []).map(\.path)
        guard !paths.isEmpty else { return }
        move(.stage(Set(paths)), failure: "Couldn’t stage the files") {
          try await sync.stageAll(laneId: laneId, paths: paths)
        }
      },
      onUnstageAll: {
        let paths = (detail.diffChanges?.staged ?? []).map(\.path)
        guard !paths.isEmpty else { return }
        move(.unstage(Set(paths)), failure: "Couldn’t unstage the files") {
          try await sync.unstageAll(laneId: laneId, paths: paths)
        }
      },
      onDiscardAllUnstaged: {
        let paths = (detail.diffChanges?.unstaged ?? []).map(\.path)
        guard !paths.isEmpty else { return }
        move(.discard(Set(paths)), failure: "Couldn’t discard every change", refreshesRoot: true) {
          for path in paths { try await sync.discardFile(laneId: laneId, path: path) }
        }
      },
      onRestoreAllStaged: {
        let paths = (detail.diffChanges?.staged ?? []).map(\.path)
        guard !paths.isEmpty else { return }
        move(.restoreStaged(Set(paths)), failure: "Couldn’t discard every change", refreshesRoot: true) {
          for path in paths { try await sync.restoreStagedFile(laneId: laneId, path: path) }
        }
      },
      onOpenDiff: { file, staged in openFileDiff(file.path, mode: staged ? "staged" : "unstaged") },
      onOpenFiles: { file in Task { await openFiles(path: file.path) } },
      onStashPush: { message in
        run("stash", failure: "Couldn’t stash the changes") {
          try await sync.stashPush(laneId: laneId, message: message, includeUntracked: true)
        }
      },
      onStashApply: { ref in
        run("stash apply", failure: "Couldn’t apply the stash") { try await sync.stashApply(laneId: laneId, stashRef: ref) }
      },
      onStashPop: { ref in
        run("stash pop", failure: "Couldn’t pop the stash") { try await sync.stashPop(laneId: laneId, stashRef: ref) }
      },
      onStashDrop: { ref in
        run("stash drop", failure: "Couldn’t drop the stash") { try await sync.stashDrop(laneId: laneId, stashRef: ref) }
      },
      onOpenCommitDiff: { commit in openCommit = commit },
      onCopyCommitMessage: { commit in
        do {
          UIPasteboard.general.string = try await sync.getCommitMessage(laneId: laneId, commitSha: commit.sha)
          ADEHaptics.success()
          model.toast = ADEToastMessage(text: "Copied commit message")
        } catch {
          model.report(error, as: "Couldn’t copy the message")
        }
      },
      onRevertCommit: { commit in
        run("revert", failure: "Couldn’t revert the commit") {
          try await sync.revertCommit(laneId: laneId, commitSha: commit.sha)
        }
      },
      onCherryPickCommit: { commit in
        run("cherry-pick", failure: "Couldn’t cherry-pick the commit") {
          try await sync.cherryPickCommit(laneId: laneId, commitSha: commit.sha)
        }
      },
      onSwitchBranch: { showBranchPicker = true },
      onRebaseLane: { pendingGitConfirmation = .rebaseLane },
      onRebaseAndPush: { pendingGitConfirmation = .rebaseAndPush },
      onForcePush: { pendingGitConfirmation = .forcePush },
      onOpenLinkedPullRequest: { pr in openPullRequest(pr) },
      onCreateLaneFromChanges: { openNewLaneWithChanges() },
      branch: inputs.supportsBranchDiff ? LaneBranchState(changes: model.branchChanges, error: model.branchError) : nil,
      branchExpanded: $model.branchExpanded,
      place: model.gitPlace,
      onOpenBranchDiff: { file in openFileDiff(file.path, mode: "branch") }
    )
  }

  // MARK: - Commands

  /// A file move, drawn with the tap.
  private func move(
    _ change: LaneGitChange,
    failure: String,
    refreshesRoot: Bool = false,
    send: @escaping @MainActor () async throws -> Void
  ) {
    var command = LaneDetailModel.Command(change: change, failure: failure, send: send)
    if refreshesRoot { command.refreshRoot = onRefreshRoot }
    withAnimation(ADEMotion.quick(reduceMotion: reduceMotion)) { model.perform(command) }
  }

  /// A command whose row shows its progress; the rest of the page waits for it.
  private func run(_ label: String, failure: String, send: @escaping @MainActor () async throws -> Void) {
    model.perform(LaneDetailModel.Command(label: label, failure: failure, refreshRoot: onRefreshRoot, send: send))
  }

  private func performConfirmed(_ confirmation: LaneGitConfirmation) {
    switch confirmation {
    case .rebaseLane:
      run("rebase", failure: "Couldn’t rebase the lane") { try await sync.startLaneRebase(laneId: laneId) }
    case .forcePush:
      run("force push", failure: "Couldn’t push") { try await sync.pushGit(laneId: laneId, forceWithLease: true) }
    case .rebaseAndPush:
      run("rebase and push", failure: "Couldn’t rebase and push") { try await runRebaseAndPush() }
    }
  }

  private func continueConflict(_ conflict: GitConflictState) {
    run("continue", failure: "Couldn’t continue") {
      if conflict.kind == "merge" {
        try await sync.mergeContinueGit(laneId: laneId)
      } else {
        try await sync.rebaseContinueGit(laneId: laneId)
      }
    }
  }

  private func abortConflict(_ conflict: GitConflictState) {
    run("abort", failure: "Couldn’t abort") {
      if conflict.kind == "merge" {
        try await sync.mergeAbortGit(laneId: laneId)
      } else {
        try await sync.rebaseAbortGit(laneId: laneId)
      }
    }
  }

  private func runRebaseAndPush() async throws {
    try await sync.startLaneRebase(laneId: laneId, pushMode: "none")
    try? await sync.fetchGit(laneId: laneId)
    let syncStatus = try await sync.fetchSyncStatus(laneId: laneId)
    if syncStatus.hasUpstream == false {
      try await sync.pushGit(laneId: laneId)
      return
    }
    if syncStatus.diverged && syncStatus.ahead > 0 {
      try await sync.pushGit(laneId: laneId, forceWithLease: true)
      return
    }
    if syncStatus.ahead > 0 {
      try await sync.pushGit(laneId: laneId)
    }
  }

  // MARK: - New lane with these changes

  /// The lanes of this lane's checkout (namespaced ids for another machine):
  /// the new lane goes there, and this lane is where the changes are copied from.
  private var sameMachineLanes: [LaneSummary] {
    let machineKey = workParseRemoteLaneId(laneId)?.machineKey
    var lanes = allLaneSnapshots.map(\.lane).filter { workParseRemoteLaneId($0.id)?.machineKey == machineKey }
    if let machineKey, let checkout = sync.remoteLaneRepo(laneId: laneId) {
      let checkouts = (sync.focusedMachineOtherCheckouts() + sync.remoteReposForActiveProject())
        .filter { $0.machineKey == machineKey }
      // A machine with one checkout has no other one to leave out.
      if checkouts.count > 1 {
        lanes = lanes.filter { lane in
          let holder = workCheckout(
            holdingLane: workParseRemoteLaneId(lane.id)?.laneId ?? lane.id,
            in: checkouts,
            answeredBy: SyncLaneCheckouts.shared.projectId(laneId: lane.id)
          )
          return (holder ?? checkouts.first)?.id == checkout.id
        }
      }
    }
    if !lanes.contains(where: { $0.id == laneId }) {
      lanes.append(currentSnapshot.lane)
    }
    return lanes
  }

  /// Where `lanes.create` goes: nil for the open project, else this lane's
  /// own checkout.
  private var newLaneTarget: LaneCreateTarget? {
    guard let repo = sync.remoteLaneRepo(laneId: laneId) else { return nil }
    return LaneCreateTarget(projectId: repo.markedProjectId, rootPath: repo.rootPath)
  }

  /// A new branch from this lane's branch with a copy of its uncommitted
  /// changes. This lane keeps its changes.
  private func openNewLaneWithChanges() {
    // A lane of another machine must reach that machine; never fall back to
    // the focused one.
    if workParseRemoteLaneId(laneId) != nil, newLaneTarget == nil {
      ADEHaptics.error()
      model.toast = ADEToastMessage(
        text: "Couldn’t make the lane",
        kind: .failure,
        detail: "This lane’s computer no longer lists this project."
      )
      return
    }
    newLaneWithChangesPresented = true
  }

  @ViewBuilder
  private var newLaneWithChangesSheet: some View {
    let lanes = sameMachineLanes
    LaneCreateSheet(
      primaryLane: lanes.first { $0.laneType == "primary" },
      lanes: lanes,
      initialMode: .newBranch,
      initialStart: LaneStart(
        from: .branch,
        branch: plainLaneStartBranch(currentSnapshot.lane.branchRef),
        on: .uncommitted
      ),
      showsModePicker: true,
      target: newLaneTarget,
      onComplete: { _ in
        ADEHaptics.success()
        await onRefreshRoot()
      }
    )
  }

  // MARK: - Links and other tabs

  private func copyLaneLink() {
    let target = sync.laneDeeplinkTarget(laneId: laneId)
    UIPasteboard.general.string = LaneDeeplinkHelpers.laneLink(
      laneId: target.laneId,
      envelope: LaneDeeplinkHelpers.envelope(
        lane: currentSnapshot.lane,
        pullRequest: model.pullRequests.first
      ),
      ownership: target.ownership
    )
    ADEHaptics.success()
    // Without its computer (still connecting, or an older host) the link
    // opens wherever it is tapped; say so rather than claim a full link.
    model.toast = ADEToastMessage(
      text: target.ownership == nil ? "Copied lane link, without its computer" : "Copied lane link"
    )
  }

  private func copyBranchLink() {
    let branch = normalizedPrBranchName(currentSnapshot.lane.branchRef)
    guard !branch.isEmpty else {
      copyLaneLink()
      return
    }
    if let pr = model.pullRequests.first {
      UIPasteboard.general.string = LaneDeeplinkHelpers.branchLink(
        repoOwner: pr.repoOwner,
        repoName: pr.repoName,
        branch: branch,
        prNumber: pr.githubPrNumber
      )
      model.toast = ADEToastMessage(text: "Copied branch link")
    } else {
      let target = sync.laneDeeplinkTarget(laneId: laneId)
      UIPasteboard.general.string = LaneDeeplinkHelpers.laneLink(
        laneId: target.laneId,
        envelope: LaneDeeplinkHelpers.envelope(lane: currentSnapshot.lane, pullRequest: nil),
        ownership: target.ownership
      )
      model.toast = ADEToastMessage(text: "Copied lane link", detail: "This branch has no GitHub remote.")
    }
    ADEHaptics.success()
  }

  private func openPullRequest(_ pr: PullRequestListItem) {
    sync.requestedPrNavigation = PrNavigationRequest(prId: pr.id, laneId: pr.laneId)
  }

  private func handleNoticeAction(_ action: LaneConnectionNoticeAction) {
    switch action {
    case .openSettings:
      sync.settingsPresented = true
    case .reconnect:
      Task {
        await sync.reconnectIfPossible(userInitiated: true)
        await refreshAll()
      }
    case .retry:
      Task { await model.refresh(asked: true) }
    }
  }

  private func openFiles(path: String? = nil) async {
    do {
      guard let workspaceId = try await laneFilesWorkspaceId(laneId: laneId, sync: sync) else {
        ADEHaptics.warning()
        model.toast = ADEToastMessage(text: "This lane has no files to browse yet", kind: .failure)
        return
      }
      sync.requestedFilesNavigation = FilesNavigationRequest(
        workspaceId: workspaceId,
        laneId: laneId,
        relativePath: path
      )
    } catch {
      model.report(error, as: "Couldn’t open Files")
    }
  }
}
