import SwiftUI

/// What the Lanes screen draws from `SyncService` and the machine fleet,
/// narrowed so a publish that changes none of it does not re-render the tab.
/// While the tab is hidden only navigation requests and the project are
/// tracked: a hidden tab used to re-render on every sync publish (~190 body
/// passes in a minute on the PRs tab). The rest stays as last drawn, so a tab
/// switch redraws nothing.
struct LanesRootInputs: Equatable {
  /// The open project, as the rows and the tab's place are keyed.
  var scope = ""
  var activeProjectId: String?
  var requestedLaneNavigationId: String?
  // Tracked only while the tab is visible.
  /// The link's own state: a list read while it was down is read again.
  var isConnected = false
  /// The link as the screen shows it: a return to the app changes nothing.
  var presentedConnectionState: RemoteConnectionState = .disconnected
  var laneStatus = SyncDomainStatus.disconnected
  var suppressHydrationNotices = false
  var activeLaneDeletionError: String?
  var laneDeletionsKeptIds: [String] = []
  var laneGithubPrItems: [GitHubPrListItem] = []
  var pendingLaneDeletionIds: Set<String> = []
  var workspaceMachineKey: String?
  var workspaceMachineName = ""
  /// The open computer is a DAEX Cloud one, which never says it is offline.
  var workspaceLinkIsCloud = false
  var hasHostProfile = false
  /// The other machines that can be read: a change reads them again.
  var liveMachineKeys: [String] = []
  /// The other machines whose lanes show, each with how its rows are drawn: a
  /// change redraws them at once.
  var machineStateKeys: [String] = []
  /// False while the workspace owner is off past its reconnect window.
  var workspaceListsWork = true
  /// The open project's repository on the account server, and its ADE
  /// Cloud lanes ADE kept without a computer (rows of the list), newest first.
  var cloudProjectOrigin: String?
  var keptCloudLanes: [CloudLaneWithoutComputer] = []
  /// Lane launches ("New computer") of this project the phone still shows.
  var keptCloudLaneLaunchCount = 0
  /// Each DAEX Cloud computer and whether it is up: a lane's page, its menu
  /// and "Computer deleted" follow that.
  var cloudComputersUp: [String: Bool] = [:]
  /// The ones the idle cleanup deletes soon, and when (ms).
  var cloudDeletions: [String: Double] = [:]
  var projectName: String?
  /// The project's logo, in the header.
  var projectIconDataUrl: String?

  @MainActor
  init(_ sync: SyncService, fleet: MachineFleet, isActive: Bool, lastDrawn: LanesRootInputs? = nil) {
    let scope = sync.screenScope
    let kept = lastDrawn?.scope == scope ? lastDrawn : nil
    if !isActive, let kept { self = kept }
    self.scope = scope
    // The account view (no computer's copy open) is a project too: its ADE
    // Cloud lanes poll and reset on a switch like a computer's project.
    activeProjectId = sync.activeProjectId ?? sync.activeAccountProjectId.map { "account:\($0)" }
    requestedLaneNavigationId = sync.requestedLaneNavigation?.id
    // A hidden tab reads once, for its first frame (`TabsAhead`).
    guard isActive || kept == nil else { return }
    isConnected = sync.connectionState == .connected
    presentedConnectionState = sync.presentedConnectionState
    laneStatus = sync.status(for: .lanes)
    suppressHydrationNotices = sync.shouldSuppressDomainHydrationNotices
    activeLaneDeletionError = sync.activeLaneDeletionError
    laneDeletionsKeptIds = sync.activeLaneDeletionsKept.map(\.id)
    laneGithubPrItems = sync.laneGithubPrItems
    pendingLaneDeletionIds = sync.pendingLaneDeletionIds
    workspaceMachineKey = sync.workspaceMachineKey
    workspaceMachineName = sync.workspaceMachineDisplayName
    workspaceLinkIsCloud = sync.isCloudFleetKey(sync.workspaceMachineKey)
    hasHostProfile = sync.activeHostProfile != nil
    liveMachineKeys = fleet.liveMachineKeys
    machineStateKeys = fleet.shownMachines.map { machine in
      let state = machine.state == .live ? "live" : String(describing: machine.rowState)
      return "\(machine.machineKey)=\(state)"
    }
    // The open computer's other folders of the repository are read with them.
    let workspaceOthers = sync.workspaceRowState == .off ? [] : sync.workspaceMachineOtherCheckouts().map(\.id)
    if isConnected { liveMachineKeys += workspaceOthers }
    machineStateKeys += workspaceOthers.map { "\($0)=\(isConnected ? "live" : String(describing: sync.workspaceRowState))" }
    workspaceListsWork = sync.workspaceMachineListsWork
    let origin = sync.cloudProjectOrigin
    cloudProjectOrigin = origin
    keptCloudLanes = origin.map { origin in
      AccountCloudStore.shared.lanesWithoutComputer
        .filter { $0.projectOrigin == origin }
        .sorted { ($0.since ?? 0) > ($1.since ?? 0) }
    } ?? []
    keptCloudLaneLaunchCount = origin.map { AccountCloudLaunchStore.shared.openLaneLaunches(origin: $0).count } ?? 0
    cloudComputersUp = Dictionary(
      sync.cloudServerInstances.map { ($0.id, $0.isAwake) }, uniquingKeysWith: { first, _ in first }
    )
    // A held one was not deleted, because its work could not be saved.
    cloudDeletions = Dictionary(
      (AccountCloudStore.shared.account?.dueForDeletion ?? [])
        .filter { $0.held == nil && AccountCloudStore.shared.deletingSoon(instanceId: $0.instanceId) != nil }
        .map { ($0.instanceId, $0.deletesAt) },
      uniquingKeysWith: { first, _ in first }
    )
    let project = sync.projects.first { $0.id == sync.activeProjectId }
    projectName = project?.displayName ?? sync.activeProject?.displayName
    projectIconDataUrl = project?.iconDataUrl
  }
}

/// The Lanes tab: a thin shell that turns `SyncService`'s publishes into
/// `LanesRootInputs`; the screen behind it is a `SteadyView` on them (the
/// Work tab's pattern).
struct LanesTabShell: View {
  @ObservedObject private var syncPublishes = SyncMenuSafePublisher.shared
  private var syncService: SyncService { syncPublishes.service }
  @EnvironmentObject private var machineFleet: MachineFleet
  /// The kept lanes are rows of the list; their launches show as cards above it.
  @ObservedObject private var cloudStore = AccountCloudStore.shared
  @ObservedObject private var cloudLaunches = AccountCloudLaunchStore.shared
  var isActive = true

  @State private var lastDrawn = LastDrawn<LanesRootInputs>()
  @State private var steady = SteadyViewHolder<LanesTabView>()

  private var inputs: LanesRootInputs {
    let next = LanesRootInputs(syncService, fleet: machineFleet, isActive: isActive, lastDrawn: lastDrawn.value)
    lastDrawn.value = next
    return next
  }

  var body: some View {
    steady(LanesTabView(syncService: syncService, machineFleet: machineFleet, isActive: isActive, inputs: inputs))
  }
}

struct LanesTabView: View, Equatable {
  @Environment(\.accessibilityReduceMotion) var reduceMotion
  @Environment(\.duoLayout) var duoLayout
  /// Deliberately not observed: what the body draws arrives in `inputs`.
  let syncService: SyncService
  let machineFleet: MachineFleet
  /// The rows, what is open, and the other machines' lanes.
  @StateObject var model: LanesRootModel
  @Namespace private var laneTransitionNamespace
  /// Only for the first frame of a project's rows. What runs with the tab
  /// reads `\.tabIsActive`, so a switch does not draw the screen again.
  private let isActive: Bool
  let inputs: LanesRootInputs

  nonisolated static func == (lhs: LanesTabView, rhs: LanesTabView) -> Bool {
    lhs.inputs == rhs.inputs
  }

  init(syncService: SyncService, machineFleet: MachineFleet, isActive: Bool, inputs: LanesRootInputs) {
    self.syncService = syncService
    self.machineFleet = machineFleet
    self.isActive = isActive
    self.inputs = inputs
    _model = StateObject(wrappedValue: LanesRootModel(
      sync: syncService,
      fleet: machineFleet,
      pinnedLaneIds: LanePins(storage: UserDefaults.standard.string(forKey: Self.pinnedLaneIdsKey) ?? "")
    ))
  }

  var laneSnapshots: [LaneListSnapshot] { model.laneSnapshots }
  var pullRequests: [PullRequestListItem] { model.pullRequests }
  var laneListPresentation: LaneListPresentation { model.presentation }
  var remoteLanes: LaneRemoteMachinesModel { model.remoteLanes }
  @State var errorMessage: String?
  /// The last pull couldn't read the account's machines or ADE Cloud computers.
  @State var cloudReadFailed = false
  @State var searchText = ""
  var quickFilter: LaneQuickFilter {
    get { model.quickFilter }
    nonmutating set { model.quickFilter = newValue }
  }
  /// The open lane, on every display: pushed on a phone, the detail column
  /// (a selection, not a push) beside the list.
  var openLaneId: String? { model.route.laneId }
  @State var addLaneSheetPresented = false
  @State var openLaneIds: [String] = []
  private static let pinnedLaneIdsKey = "ade.lanes.pinnedIds"
  @SavedSetting(LanesTabView.pinnedLaneIdsKey) private var pinnedLaneIdsStorage: String = ""
  /// How the list is cut (desktop's Group by State / List).
  @SavedSetting("ade.lanes.groupBy") var laneGroupByRaw = LaneListGroupBy.state.rawValue
  /// State-group collapse markers. Groups that start folded record an explicit
  /// open (`open:<id>`); groups that start open record an explicit close.
  @SavedSetting("ade.lanes.collapsedStateGroups") var laneStateGroupMarkersStorage = ""
  @State var primaryBranches: [GitBranchSummary] = []
  @State var primaryBranchLaneId: String?
  @State var primaryBranchError: String?
  @State var detailSheetTarget: LaneDetailSheetTarget?
  /// "Wake and move" on a lane at rest: its live detail opens the move.
  @State var moveAfterWakeLaneId: String?
  @State var batchManageLaneIds: [String] = []
  @State var batchManagePresented = false
  @State var menuQuestion: WorkMenuQuestion?
  @State var refreshFeedbackToken = 0
  @State private var lastLanesLocalProjectionReload = Date.distantPast
  @State private var lastHandledLanesProjectionKey: String?
  /// Which machines' lanes the list shows (the filter chips).
  var machineFilter: LaneMachineFilter {
    get { model.machineFilter }
    nonmutating set { model.machineFilter = newValue }
  }
  /// Live lane actions have been waiting long enough to say so (see
  /// `liveActionNoticePresentation`).
  @State var laneLiveActionWaitIsLong = false
  /// The Archived filter's Recently deleted rows, kept across filter changes
  /// so switching back shows them at once while they read again.
  @State var recentlyDeletedStore = RecentlyDeletedStore()

  var scope: LaneListScope { quickFilter.scope }

  var pinnedLaneIds: LanePins {
    get { LanePins(storage: pinnedLaneIdsStorage) }
    nonmutating set { pinnedLaneIdsStorage = newValue.storage }
  }

  var laneGroupBy: LaneListGroupBy {
    LaneListGroupBy(rawValue: laneGroupByRaw) ?? .state
  }

  var laneStateGroupMarkers: Set<String> {
    get {
      Set(laneStateGroupMarkersStorage.split(separator: ",").map(String.init).filter { !$0.isEmpty })
    }
    nonmutating set {
      laneStateGroupMarkersStorage = newValue.sorted().joined(separator: ",")
    }
  }

  var laneStatus: SyncDomainStatus {
    syncService.status(for: .lanes)
  }

  /// Whether the lane actions are drawn as usable. A command tapped while the
  /// link is coming back waits for it.
  var canRunLiveActions: Bool {
    laneAllowsLiveActions(connectionState: syncService.presentedConnectionState, laneStatus: laneStatus)
  }

  /// The link as a pass draws it. One behind another tab (a fold, a turn of an
  /// iPad) can draw a link that `inputs`, still as last shown, says nothing of.
  private struct DrawnLink: Equatable {
    let state: RemoteConnectionState
    let lanes: SyncDomainStatus
    let listsWork: Bool
  }

  private var link: DrawnLink {
    DrawnLink(
      state: syncService.presentedConnectionState,
      lanes: laneStatus,
      listsWork: syncService.workspaceMachineListsWork
    )
  }

  @State private var linkRedraws = 0

  /// Fleet-aware live-action check for a specific lane row: remote lanes on a
  /// live fleet machine remain actionable even while the workspace owner is offline.
  func canRunLiveActions(for laneId: String) -> Bool {
    laneAllowsLiveActions(
      laneId: laneId,
      workspaceConnectionState: syncService.presentedConnectionState,
      workspaceLaneStatus: laneStatus,
      workspaceMachineKey: syncService.workspaceMachineKey,
      isFleetMachineLive: { machineKey in
        remoteLanes.machines.first(where: { $0.machineKey == machineKey })?.isLive
          ?? machineFleet.isLive(machineKey)
      }
    )
  }

  /// True when a new lane can be created on either the live workspace owner or
  /// a live fleet machine (or via Start on in account project scope).
  var canCreateLane: Bool {
    canRunLiveActions
      || remoteLanes.otherMachines.contains(where: { $0.isLive && !syncService.isCloudFleetKey($0.machineKey) })
      || syncService.isAccountProjectScope
  }

  var transitionNamespace: Namespace.ID? {
    ADEMotion.allowsMatchedGeometry(reduceMotion: reduceMotion) ? laneTransitionNamespace : nil
  }

  var lanesProjectionReloadKey: String {
    "\(inputs.scope)|\(syncService.lanesProjectionRevision)|\(syncService.presentedConnectionState == .connected)"
  }

  var primaryBranchReloadKey: String {
    "\(primaryLane?.id ?? "none")-\(canRunLiveActions)-\(syncService.canSendLiveRequests())"
  }

  /// Reads the other machines while the tab is on screen, for the open or
  /// account-scoped project, and again when a machine's live link comes or goes.
  var remoteLanesPollKey: String? {
    guard let projectId = inputs.activeProjectId ?? syncService.activeAccountProjectId else { return nil }
    return "\(projectId)|\(inputs.liveMachineKeys.joined(separator: ","))"
  }

  /// Which other machines show, and how: their rows change with it at once.
  private var remoteLanesShownKey: String? {
    guard let projectId = inputs.activeProjectId ?? syncService.activeAccountProjectId else { return nil }
    return "\(projectId)|\(inputs.machineStateKeys.joined(separator: ","))"
  }

  /// The lane other devices see as open here. A lane whose ADE Cloud computer
  /// is not up has nobody to tell.
  private var presenceLaneId: String? {
    guard let laneId = openLaneId, model.knowsLane(laneId) else { return nil }
    if let fleetKey = workParseRemoteLaneId(laneId)?.machineKey ?? syncService.workspaceMachineKey,
       cloudLaneShowsAtRest(fleetKey: fleetKey, sync: syncService) { return nil }
    return laneId
  }

  private var lanesRootContent: some View {
    DuoLayoutSwitch { isWide in
      // The Duo's inner display has room for the list beside a lane's detail;
      // every other size keeps the phone's push navigation. Both show the
      // model's route, so a fold keeps the lane and the file on screen.
      if isWide {
        duoLanesSplitBody
      } else {
        lanesPhoneBody
      }
    }
    .adeToast($model.toast)
    .sensoryFeedback(.success, trigger: refreshFeedbackToken)
    .modifier(LanesTabPresence(laneId: presenceLaneId, sync: syncService))
    // Times the "Waiting for live lane actions" notice: shown only if the wait
    // outlasts the routine re-sync a visit starts. A wait that goes on over a
    // tab switch keeps its notice.
    .activeTabTask(id: laneLiveActionsWaiting) { waiting in
      if waiting { try? await Task.sleep(for: .seconds(4)) }
      guard !Task.isCancelled, laneLiveActionWaitIsLong != waiting else { return }
      laneLiveActionWaitIsLong = waiting
    }
    // Showing Lanes (a tab switch or a project open) checks the connection the
    // way Settings used to by accident; it never blocks the list.
    .activeTabTask(id: inputs.activeProjectId ?? "") { _ in
      syncService.recoverConnectionsIfStale(reason: "lanes.appear")
    }
  }

  /// A link still coming back is asked once it is up.
  private func reloadPrimaryBranches(_ reloadKey: String) async {
    guard !canRunLiveActions || syncService.canSendLiveRequests() else { return }
    await refreshPrimaryBranches(force: false)
  }

  private func reloadProjection(_ reloadKey: String) async {
    guard lastHandledLanesProjectionKey != reloadKey || laneSnapshots.isEmpty else { return }
    let now = Date()
    if !laneSnapshots.isEmpty {
      let elapsed = now.timeIntervalSince(lastLanesLocalProjectionReload)
      if elapsed < 0.35 {
        try? await Task.sleep(for: .milliseconds(max(1, Int((0.35 - elapsed) * 1_000))))
        guard !Task.isCancelled, lanesProjectionReloadKey == reloadKey else { return }
      }
    }
    lastLanesLocalProjectionReload = Date()
    let needsInitialRemoteHydration = laneSnapshots.isEmpty
      && syncService.presentedConnectionState == .connected
      && laneStatus.phase != .ready
    // The phone's own rows, when the first frame had no time to read them.
    if needsInitialRemoteHydration, !model.hasRead { await reload() }
    await reload(refreshRemote: needsInitialRemoteHydration)
    guard !Task.isCancelled, lanesProjectionReloadKey == reloadKey else { return }
    lastHandledLanesProjectionKey = reloadKey
  }

  /// Hidden, the tab draws nothing for a link that changes: it draws again when
  /// it comes forward on another link than it drew.
  private var lanesOnCurrentLink: some View {
    let _ = linkRedraws
    let drawn = link
    return lanesRootContent
      .onActiveTabChange(synced: { link }) { if $0 != drawn { linkRedraws += 1 } }
  }

  var body: some View {
    let _ = ScrollDiagnostics.shared.count(.lanesBody)
    lanesOnCurrentLink
    .activeTabTask(synced: { primaryBranchReloadKey }, reloadPrimaryBranches)
    .activeTabTask(synced: { lanesProjectionReloadKey }, reloadProjection)
    // Their lanes are listed from what this phone holds, before any answer.
    .onActiveTabChange(of: remoteLanesShownKey) { _ in
      remoteLanes.showKnown(sync: syncService, fleet: machineFleet)
    }
    .activeTabTask(id: remoteLanesPollKey, inForegroundOnly: true) { _ in
      while !Task.isCancelled {
        await remoteLanes.refresh(sync: syncService, fleet: machineFleet)
        try? await Task.sleep(nanoseconds: LaneRemoteMachinesModel.refreshIntervalNanoseconds)
      }
    }
    .onActiveTabChange(of: true) { _ in model.readPhoneForFirstFrame() }
    .onChange(of: inputs.scope) { _, scope in
      // The tab stays mounted across a project switch: the new project's own
      // rows take the place of the previous one's in this same frame.
      model.adopt(scope: scope, isActive: isActive)
      lastHandledLanesProjectionKey = nil
      openLaneIds = []
      primaryBranches = []
      primaryBranchLaneId = nil
      errorMessage = nil
    }
    // Runs on appear, when the tab comes forward, and for each new request. A
    // lane this phone knows opens in the frame the tab appears in.
    .onActiveTabChange(of: inputs.requestedLaneNavigationId) { _ in openRequestedLaneIfKnown() }
    .activeTabTask(id: inputs.requestedLaneNavigationId) { _ in
      await handleRequestedLaneNavigation()
    }
    .onChange(of: searchText) { _, _ in refreshLaneListPresentation() }
    .onChange(of: pinnedLaneIds) { _, _ in refreshLaneListPresentation() }
    .onChange(of: syncService.laneGithubPrItems) { _, _ in refreshLaneListPresentation() }
    .onChange(of: syncService.workspaceMachineListsWork) { _, _ in refreshLaneListPresentation() }
    .onChange(of: machineFilter) { _, _ in refreshLaneListPresentation() }
    // A lane leaves Active (or turns Stale) when its window ends, with no new
    // data to say so: regroup at that moment. Replaced whenever the grouping
    // changes, and cancelled while the tab is off screen.
    .activeTabTask(id: laneListPresentation.stateGrouping.nextBoundary) { boundary in
      let wait = boundary.timeIntervalSinceNow + 1
      if wait > 0 {
        try? await Task.sleep(for: .seconds(wait))
      }
      guard !Task.isCancelled else { return }
      refreshLaneListPresentation()
    }
    // The badge counts follow the workspace roster (the Hub's rule) between reloads.
    .onActiveTabChange(synced: { syncService.rosterRevision }) { model.recountFromRoster(revision: $0) }
    .onActiveTabChange(synced: { syncService.knownCheckoutsScope }) { _ in model.takeOwnIds() }
    .onChange(of: remoteLanes.hasRead) { _, _ in model.forgetRestoredLaneIfGone() }
    .activeTabTask(id: model.needsRowsForRestoredLane ? true : nil) { _ in await reload() }
    .onChange(of: remoteLanes.machines) { _, machines in
      // A machine that left the list cannot stay the filter: it would hide
      // every row, this machine's too.
      // "ADE Cloud" is no one machine's key: it stays while any cloud lane's
      // computer is listed (or the project has no computer's copy, where the
      // chip always shows).
      if case .machine(let key) = machineFilter {
        let stillListed = key == ADECloudMachine.id
          ? syncService.isAccountProjectScope
            || syncService.isCloudFleetKey(syncService.workspaceMachineKey)
            || machines.contains(where: { syncService.isCloudFleetKey($0.machineKey) })
          : machines.contains(where: { $0.machineKey == key && !$0.usesProjectLink })
        if !stillListed { machineFilter = .all }
      }
      refreshLaneListPresentation()
      model.forgetRestoredLaneIfGone()
    }
    .onChange(of: syncService.pendingLaneDeletionIds) { _, _ in
      refreshLaneListPresentation()
      let pendingIds = syncService.pendingLaneDeletionIds
      openLaneIds.removeAll { pendingIds.contains($0) }
      if let openLaneId, pendingIds.contains(openLaneId) { model.closeLane() }
    }
    .sheet(isPresented: $addLaneSheetPresented) {
      StartOnAccountHost {
        AddLaneSheet(
          machines: laneCreateMachines,
          startOn: laneStartOnContext,
          onLaneCreated: { createdLaneId in
            addLaneSheetPresented = false
            if !openLaneIds.contains(createdLaneId) {
              openLaneIds.insert(createdLaneId, at: 0)
            }
            if isWorkRemoteLaneId(createdLaneId) {
              await remoteLanes.refresh(sync: syncService, fleet: machineFleet)
            } else {
              await reload(refreshRemote: true)
            }
          }
        )
      }
    }
    .sheet(item: $detailSheetTarget) { target in
      NavigationStack {
        if let fleetKey = cloudLaneFleetKey(target.laneId, sync: syncService),
           laneRestsOnCloud(target.laneId, sync: syncService),
           let subject = cloudLaneAtRestSubject(fleetKey: fleetKey, lane: target.snapshot.lane, sync: syncService) {
          // A lane whose ADE Cloud computer is asleep: what the account keeps
          // for it, with no wake.
          CloudLaneAtRestScreen(subject: subject, onAwake: {
            detailSheetTarget = nil
            await reloadAfterLaneAction(target.laneId, refreshRemote: true)
          }, onAwakeToMove: {
            moveAfterWakeLaneId = target.laneId
            detailSheetTarget = nil
            await reloadAfterLaneAction(target.laneId, refreshRemote: true)
          })
          .toolbar {
            ToolbarItem(placement: .cancellationAction) {
              Button("Done") { detailSheetTarget = nil }
            }
          }
        } else if let (machine, snapshot) = remoteLanes.lane(target.laneId) {
          // A lane of another copy: its siblings and its reads are that copy's.
          LaneDetailScreen(
            laneId: target.laneId,
            initialSnapshot: snapshot,
            allLaneSnapshots: machine.snapshots,
            initialPage: .git,
            machineName: snapshot.placeName(machine.name) ?? machine.name,
            moveAfterWake: moveAfterWake(target.laneId),
            onRefreshRoot: { await remoteLanes.refresh(sync: syncService, fleet: machineFleet, asksAgain: true) }
          )
        } else {
          LaneDetailScreen(
            laneId: target.laneId,
            initialSnapshot: target.snapshot,
            allLaneSnapshots: laneSnapshots,
            initialPage: .git,
            machineName: workspaceMachineName,
            moveAfterWake: moveAfterWake(target.laneId),
            onRefreshRoot: { await reload(refreshRemote: true, includeDecorations: false) }
          )
        }
      }
      .cloudLaneActionsHost()
      // A lane's share sheet, asked from the lane page inside this sheet.
      // Inset sheets always present as a sheet rather than applying root-window fold math.
      .laneShareSheetHost(allowsColumn: false)
    }
    .modifier(WorkMenuQuestions(question: $menuQuestion, onSetEmoji: { applyLaneEmoji($1, to: $0.id) }) {
      await reload(refreshRemote: true)
    })
    .sheet(isPresented: $batchManagePresented) {
      LaneBatchManageSheet(
        snapshots: laneSnapshots.filter { batchManageLaneIds.contains($0.lane.id) }
      ) {
        await reload(refreshRemote: true)
      }
    }
  }

  /// The phone layout: the same list as the inner display's left column,
  /// with each lane's detail (the same Overview | Git screen) pushed on top.
  private var lanesPhoneBody: some View {
    StackOpensWithPages(path: Binding(get: { model.stack }, set: { model.popped(to: $0) })) {
      lanesListContent
        .navigationDestination(for: LanesStackPage.self) { page in
          switch page {
          case .lane(let laneId):
            laneDestination(laneId)
          case .diff(let request):
            LaneDiffScreen(request: request, pushed: true) { model.closeDiff() }
          }
        }
    }
  }

  /// The machines a new lane can go to: this project's checkout on the
  /// workspace owner and on every live machine, least busy first.
  var laneCreateMachines: [LaneCreateMachine] {
    var machines: [LaneCreateMachine] = []
    if canRunLiveActions, !syncService.isAccountProjectScope, !syncService.isCloudFleetKey(syncService.workspaceMachineKey) {
      machines.append(LaneCreateMachine(
        id: "",
        name: workspaceMachineName,
        primaryLane: primaryLane,
        lanes: laneSnapshots.map(\.lane),
        target: nil,
        runningCount: laneSnapshots.reduce(0) { $0 + $1.runtime.runningCount }
      ))
    }
    // A cloud lane's computer holds that one lane: no place to start another
    // (as `startOnCandidates`). A new cloud lane starts from Work's new chat.
    for machine in remoteLanes.otherMachines where machine.isLive && !syncService.isCloudFleetKey(machine.machineKey) {
      // The new lane goes to the machine's main copy: only its lanes can be a
      // base or a parent there, not those of its other copies.
      let lanes = machine.snapshots.filter { $0.checkoutProjectId == machine.projectId }.map(\.lane)
      machines.append(LaneCreateMachine(
        id: machine.machineKey,
        name: machine.name,
        primaryLane: lanes.first { $0.laneType == "primary" },
        lanes: lanes,
        target: LaneCreateTarget(projectId: machine.markedProjectId, rootPath: machine.rootPath),
        runningCount: machine.snapshots.reduce(0) { $0 + $1.runtime.runningCount }
      ))
    }
    return machineChoicesLeastBusyFirst(machines, runningCount: \.runningCount)
  }

  /// The Start-on list for an account project. Nil for a folder that is not
  /// on the account: the sheet keeps its list of live machines.
  var laneStartOnContext: LaneStartOnContext? {
    guard let project = syncService.accountProjectForActiveProject() else { return nil }
    let workspaceLinkKey = syncService.workspaceMachineKey
    var candidates = syncService.startOnCandidates(for: project)
    // A computer whose lanes this tab reads is a live copy, also when the
    // account does not list its copy yet (it publishes on its next beat, as
    // right after "Copy to").
    for machine in laneCreateMachines {
      guard let key = machine.id.isEmpty ? workspaceLinkKey : machine.id else { continue }
      if let index = candidates.firstIndex(where: { $0.fleetKey == key }) {
        // A clone-first row that now has lanes holds its computer's only copy.
        if candidates[index].kind == .cloneFirst { candidates[index].isMain = true }
        candidates[index].kind = .copy
        candidates[index].isLive = true
        continue
      }
      candidates.append(StartOnCandidate(
        accountMachineKey: AccountService.shared.machine(forFleetKey: key)?.machineKey ?? "fleet:\(key)",
        fleetKey: key,
        name: machine.name,
        symbol: machineSymbol(machineKey: key, name: machine.name),
        kind: .copy,
        isMain: true,
        lastSeenAt: 0,
        isLive: true
      ))
    }
    return LaneStartOnContext(
      accountProjectId: project.id,
      projectName: project.name,
      accountProject: project,
      candidates: resolveStartOn(candidates, lastMachineKey: StartOnMemory.lastMachine(for: project.id)),
      workspaceLinkKey: workspaceLinkKey,
      connect: { candidate in
        switch await syncService.connectForStartOn(accountMachineKey: candidate.accountMachineKey) {
        case .failure(let failure):
          return failure.message
        case .success(let key):
          return await awaitStartOnLanes(machineKey: key, name: candidate.name)
        }
      },
      copy: { candidate in
        switch await syncService.putAccountProjectCopy(project, onAccountMachine: candidate.accountMachineKey) {
        case .failure(let failure):
          return failure.message
        case .success(let copy):
          return await awaitStartOnLanes(machineKey: copy.phoneKey, name: candidate.name)
        }
      },
      onCopied: { candidate, phoneKey in
        await awaitStartOnLanes(machineKey: phoneKey, name: candidate.name)
      }
    )
  }

  /// Waits (bounded) until a computer's roster lists the open repository,
  /// then reads its lanes once, so Start on can open the lane form there.
  /// Nil when its lanes are in; otherwise what to tell the user.
  @MainActor
  private func awaitStartOnLanes(machineKey: String, name: String) async -> String? {
    if machineKey == syncService.workspaceMachineKey { return nil }
    let deadline = Date().addingTimeInterval(20)
    while !syncService.remoteReposForActiveProject().contains(where: { $0.machineKey == machineKey }) {
      guard Date() < deadline, !Task.isCancelled else {
        return "\(name) is connected, but it does not list this project yet. Try again in a moment."
      }
      try? await Task.sleep(nanoseconds: 400_000_000)
    }
    await remoteLanes.refresh(sync: syncService, fleet: machineFleet)
    return nil
  }

  // MARK: - Top bar

  /// In the top bar, beside the hub back button and the activity bell.
  var addLaneActionButton: some View {
    LaneAddButton(enabled: canCreateLane) {
      if canCreateLane {
        addLaneSheetPresented = true
      } else {
        handleBlockedLiveAction()
      }
    }
  }
}

/// Tells other devices which lane is open here, for as long as the tab is on
/// screen.
private struct LanesTabPresence: ViewModifier {
  let laneId: String?
  let sync: SyncService
  @Environment(\.tabIsActive) private var tabIsActive

  func body(content: Content) -> some View {
    content.onChange(of: tabIsActive ? laneId : nil, initial: true) { previous, laneId in
      if let previous, previous != laneId { sync.releaseLaneOpen(laneId: previous) }
      if let laneId { sync.announceLaneOpen(laneId: laneId) }
    }
  }
}

/// The Lanes tab's add-lane button, in the root top bar: the Hub's quiet
/// round add button.
struct LaneAddButton: View {
  let enabled: Bool
  let action: () -> Void

  var body: some View {
    Button(action: action) {
      ADEKitCircleIcon(systemImage: "plus")
    }
    .buttonStyle(.plain)
    .opacity(enabled ? 1 : 0.55)
    .accessibilityLabel("Add lane")
    .accessibilityHint(enabled ? "Opens lane creation options" : "Reconnect to machine before creating lanes")
  }
}
