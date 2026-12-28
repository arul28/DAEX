import Combine
import SwiftUI

/// Where the Lanes tab was left. Kept across a fold, a turn and a launch.
struct LanesTabRoute: Codable, Equatable {
  var laneId: String?
  /// The lane's page shows Git, not Overview.
  var showsGit: Bool?
  /// The file open over the lane's page.
  var diff: LaneDiffRequest?
  var filter: LaneQuickFilter?
}

/// One page of the phone's Lanes stack. Both come from the tab's route, so the
/// phone and the split always show the same lane and the same file.
enum LanesStackPage: Hashable {
  case lane(String)
  case diff(LaneDiffRequest)
}

/// The Lanes tab's rows and what is open in it.
///
/// It opens on what this phone already knows: the rows it last showed for the
/// project, else the phone's own database, and the other computers' lanes from
/// their rosters. Reads replace those rows in place.
@MainActor
final class LanesRootModel: ObservableObject {
  /// The tab as it was left in one project.
  private struct Shown {
    let lanes: [LaneListSnapshot]
    let pullRequests: [PullRequestListItem]
    let route: LanesTabRoute
    let place: ListPlace
  }

  private static let memoryKey = "lanes-root"

  let remoteLanes: LaneRemoteMachinesModel
  private let sync: SyncService
  private let fleet: MachineFleet

  /// The project the rows belong to (`SyncService.screenScope`).
  private(set) var scope: String
  /// The rows as they were read, without the changes in `LaneEdits`.
  private var readLanes: [LaneListSnapshot] = []
  @Published private(set) var laneSnapshots: [LaneListSnapshot] = []
  @Published private(set) var pullRequests: [PullRequestListItem] = []
  @Published private(set) var presentation = LaneListPresentation.empty
  /// The phone's own rows have been read: until then the list draws nothing,
  /// and never says there are no lanes.
  @Published private(set) var hasRead = false
  /// The rows were read after the computer had sent them all: a lane that is
  /// not among them is gone.
  @Published private var hasAllLanes = false
  @Published private(set) var route = LanesTabRoute() {
    didSet {
      guard route != oldValue else { return }
      AppRestorationStore.shared.setRoute(route == LanesTabRoute() ? nil : route, for: .lanes, scope: scope)
      remember()
    }
  }
  /// Which machines' lanes the list shows.
  @Published var machineFilter: LaneMachineFilter = .all
  @Published var toast: ADEToastMessage?
  /// The list's top row, for a list that is built again after a fold.
  private(set) var place = ListPlace()
  /// The open lane comes from an earlier visit, so it may be gone by now.
  private var laneIsRestored = false
  /// The roster revision the badge counts were last taken from.
  private var countedRoster: Int?
  private var searchText = ""
  private var pinnedLaneIds: LanePins
  private var subscriptions: Set<AnyCancellable> = []

  init(sync: SyncService, fleet: MachineFleet, pinnedLaneIds: LanePins) {
    self.sync = sync
    self.fleet = fleet
    self.pinnedLaneIds = pinnedLaneIds
    remoteLanes = LaneRemoteMachinesModel()
    scope = sync.screenScope
    // The rows of other machines are part of this tab: their changes are its own.
    remoteLanes.objectWillChange
      .sink { [weak self] in self?.objectWillChange.send() }
      .store(in: &subscriptions)
    LaneEdits.shared.changed
      .sink { [weak self] in self?.drawEdits() }
      .store(in: &subscriptions)
    showScope(isActive: true)
  }

  /// Another project is open: its rows as they were last shown, never the ones
  /// of the project before.
  func adopt(scope next: String, isActive: Bool) {
    guard next != scope else { return }
    scope = next
    machineFilter = .all
    showScope(isActive: isActive)
  }

  private func showScope(isActive: Bool) {
    let shown: Shown? = ScreenMemory.shared.value(Self.memoryKey, scope: scope)
    readLanes = shown?.lanes ?? []
    laneSnapshots = LaneEdits.shared.applied(to: readLanes)
    pullRequests = shown?.pullRequests ?? []
    hasRead = shown != nil
    hasAllLanes = false
    place = shown?.place ?? ListPlace()
    place.keep(as: .lanesList, scope: scope)
    route = ownIds(Self.keptRoute(scope: scope, shown: shown))
    laneIsRestored = route.laneId != nil
    remoteLanes.reset(scope: scope)
    remoteLanes.showKnown(sync: sync, fleet: fleet)
    if isActive { readPhoneForFirstFrame() }
    rebuildPresentation()
  }

  /// The saved route first: it moves with the project when a computer's copy
  /// of it opens, and the rows kept in memory do not.
  private static func keptRoute(scope: String, shown: Shown?) -> LanesTabRoute {
    AppRestorationStore.shared.route(.lanes, scope: scope) ?? shown?.route ?? LanesTabRoute()
  }

  /// The tab opens on a lane, not on its list.
  static func opensOnPage(_ sync: SyncService) -> Bool {
    let scope = sync.screenScope
    return keptRoute(scope: scope, shown: ScreenMemory.shared.value(memoryKey, scope: scope)).laneId != nil
  }

  /// A lane opened from another computer's rows names that computer. Once the
  /// project is open on it, its lanes go by their own ids; those of its other
  /// checkouts keep naming it.
  private func ownIds(_ kept: LanesTabRoute) -> LanesTabRoute {
    func own(_ laneId: String) -> String { sync.ownLaneId(laneId) ?? laneId }
    var next = kept
    next.laneId = kept.laneId.map(own)
    next.diff = kept.diff.map { diff in
      LaneDiffRequest(
        laneId: own(diff.laneId),
        path: diff.path,
        mode: diff.mode,
        compareRef: diff.compareRef,
        compareTo: diff.compareTo,
        title: diff.title
      )
    }
    return next
  }

  /// The computer has told which copies it has (`SyncService.ownLaneId`): the
  /// open lane goes by its own id from now on.
  func takeOwnIds() {
    let own = ownIds(route)
    guard own != route else { return }
    // A typed diff is kept by its lane's id.
    if own.diff != route.diff { dropDiffDraft() }
    adeWithoutAnimation { route = own }
    forgetRestoredLaneIfGone()
  }

  /// A restored lane names the workspace owner, which has not told yet whether
  /// it is the open project's or another copy's.
  private func isWaitingForCheckouts(of laneId: String) -> Bool {
    workParseRemoteLaneId(laneId)?.machineKey == sync.workspaceMachineKey && !sync.workspaceCheckoutsAreKnown
  }

  /// The tab is about to be drawn and has no rows: the phone's saved ones, in
  /// this same frame.
  func readPhoneForFirstFrame() {
    let areAllSent = lanesAreSent
    guard !hasRead, let saved = sync.firstFrameRead({
      ($0.fetchLaneListSnapshots(includeArchived: true), $0.fetchPullRequestListItems())
    }) else { return }
    show(lanes: saved.value.0, pullRequests: saved.value.1, areAllSent: areAllSent)
  }

  /// The computer has sent this project's lanes to the phone.
  var lanesAreSent: Bool {
    switch sync.status(for: .lanes).phase {
    case .ready, .failed: return true
    default: return false
    }
  }

  /// Fresh rows from the phone's database. `areAllSent` is `lanesAreSent` from
  /// before they were read.
  func show(lanes: [LaneListSnapshot], pullRequests next: [PullRequestListItem], areAllSent: Bool) {
    readLanes = laneSnapshotsByHubRule(
      laneSnapshotsWithoutCloudMainCheckout(lanes, machineKey: sync.workspaceMachineKey, sync: sync),
      roster: sync.activeProject.flatMap { sync.rosterProject(for: $0) }
    )
    LaneEdits.shared.settle(with: readLanes)
    let shown = LaneEdits.shared.applied(to: readLanes)
    if laneSnapshots != shown { laneSnapshots = shown }
    if pullRequests != next { pullRequests = next }
    if !hasRead { hasRead = true }
    if areAllSent { hasAllLanes = true }
    remember()
    rebuildPresentation()
    forgetRestoredLaneIfGone()
  }

  /// The badge counts follow the workspace roster (the Hub's rule) between reads.
  func recountFromRoster(revision: Int) {
    guard hasRead, countedRoster != revision else { return }
    countedRoster = revision
    readLanes = laneSnapshotsByHubRule(readLanes, roster: sync.activeProject.flatMap { sync.rosterProject(for: $0) })
    drawEdits()
    forgetRestoredLaneIfGone()
  }

  private func drawEdits() {
    remoteLanes.drawEdits()
    let shown = LaneEdits.shared.applied(to: readLanes)
    if laneSnapshots != shown { laneSnapshots = shown }
    rebuildPresentation()
  }

  private func remember() {
    guard hasRead else { return }
    ScreenMemory.shared.store(
      Shown(lanes: readLanes, pullRequests: pullRequests, route: route, place: place),
      Self.memoryKey,
      scope: scope
    )
  }

  // MARK: What is open

  var stack: [LanesStackPage] {
    guard let laneId = route.laneId else { return [] }
    return [.lane(laneId)] + (route.diff.map { [.diff($0)] } ?? [])
  }

  /// The phone's stack was popped, by its Back button or an edge swipe.
  func popped(to pages: [LanesStackPage]) {
    if pages.isEmpty {
      closeLane()
    } else if pages.count == 1 {
      closeDiff()
    }
  }

  func openLane(_ laneId: String, onGit: Bool = false) {
    laneIsRestored = false
    if route.laneId == laneId, !onGit { return }
    dropDiffDraft()
    route = LanesTabRoute(laneId: laneId, showsGit: onGit ? true : nil, filter: route.filter)
  }

  func closeLane() {
    guard route.laneId != nil else { return }
    dropDiffDraft()
    route = LanesTabRoute(filter: route.filter)
  }

  func openDiff(_ request: LaneDiffRequest) {
    guard route.diff != request else { return }
    dropDiffDraft()
    route.diff = request
  }

  func closeDiff() {
    guard route.diff != nil else { return }
    dropDiffDraft()
    route.diff = nil
  }

  /// Leaving a file drops what was typed over it, as it always did. A fold
  /// does not leave it.
  private func dropDiffDraft() {
    if let diff = route.diff { LaneDiffModel.forget(diff, scope: scope) }
  }

  var lanePage: LaneDetailPage {
    get { route.showsGit == true ? .git : .overview }
    set { route.showsGit = newValue == .git ? true : nil }
  }

  var quickFilter: LaneQuickFilter {
    get { route.filter ?? .active }
    set {
      route.filter = newValue == .active ? nil : newValue
      rebuildPresentation()
    }
  }

  /// A lane reopened from an earlier visit whose rows are still to come: its
  /// page waits instead of saying the lane is gone.
  func isWaiting(forLane laneId: String) -> Bool {
    guard laneIsRestored, route.laneId == laneId, !computerHasSentLanes(with: laneId) else { return false }
    guard let remote = workParseRemoteLaneId(laneId) else {
      return !hasRead || sync.laneComputerLink(nil) != .down
    }
    if isWaitingForCheckouts(of: laneId) { return sync.laneComputerLink(laneId) != .down }
    guard remoteLanes.hasRead else { return true }
    switch sync.laneComputerLink(laneId) {
    case .coming: return true
    case .up: return remoteLanes.machines.contains { $0.machineKey == remote.machineKey && $0.error == nil }
    case .down: return false
    }
  }

  private func computerHasSentLanes(with laneId: String) -> Bool {
    if isWaitingForCheckouts(of: laneId) { return false }
    if workParseRemoteLaneId(laneId) != nil { return remoteLanes.hasAnswered(without: laneId, sync: sync) }
    // A lane made since the rows were sent is in the computer's roster first.
    let roster = sync.activeProject.flatMap { sync.rosterProject(for: $0) }
    return hasAllLanes && roster?.lanes.contains { $0.id == laneId } != true
  }

  /// The computer has sent the lanes a restored one waits for: the phone's rows
  /// are to be read again.
  var needsRowsForRestoredLane: Bool {
    laneIsRestored && !hasAllLanes && lanesAreSent && route.laneId.map { workParseRemoteLaneId($0) == nil } == true
  }

  /// A lane reopened from an earlier visit that no longer exists: back to the
  /// list, rather than on a page that says so. Only its own computer's lanes
  /// say that: one that is away says nothing.
  func forgetRestoredLaneIfGone() {
    guard laneIsRestored, let laneId = route.laneId else { return }
    guard !knowsLane(laneId) else {
      laneIsRestored = false
      return
    }
    guard computerHasSentLanes(with: laneId) else { return }
    let accountLaneId = workParseRemoteLaneId(laneId)?.laneId ?? laneId
    guard !AccountCloudStore.shared.lanesWithoutComputer.contains(where: { $0.laneId == accountLaneId }) else { return }
    adeWithoutAnimation { closeLane() }
  }

  func knowsLane(_ laneId: String) -> Bool {
    laneSnapshots.contains { $0.lane.id == laneId } || remoteLanes.listedId(laneId) != nil
  }

  // MARK: The list

  func rebuildPresentation(searchText: String, pinnedLaneIds: LanePins) {
    self.searchText = searchText
    self.pinnedLaneIds = pinnedLaneIds
    rebuildPresentation()
  }

  /// A host-side lane delete may take several minutes. Keep its stale local
  /// snapshot out of navigation and list affordances while SyncService owns
  /// that cleanup request. Past its reconnect window the workspace owner's
  /// lanes are not listed, so the open-lane tray and the filter counts drop
  /// them too.
  var visibleLaneSnapshots: [LaneListSnapshot] {
    guard sync.workspaceMachineListsWork else { return [] }
    return laneSnapshots.filter { !sync.isLaneDeletionPending($0.lane.id) }
  }

  /// Whether the machine filter shows another machine's lanes. "ADE Cloud"
  /// is one machine: its chip keeps every cloud lane's computer.
  func machineFilterKeeps(_ machineKey: String) -> Bool {
    // The open computer's other checkouts show with its own lanes.
    if machineKey == sync.workspaceMachineKey { return showsWorkspaceMachineLanes }
    switch machineFilter {
    case .all: return true
    case .projectLink: return false
    case .machine(let key):
      return key == ADECloudMachine.id ? sync.isCloudFleetKey(machineKey) : key == machineKey
    }
  }

  var showsWorkspaceMachineLanes: Bool {
    // Off past its reconnect window: its lanes are not listed.
    guard sync.workspaceMachineListsWork else { return false }
    switch machineFilter {
    case .all, .projectLink: return true
    case .machine(let key):
      return key == ADECloudMachine.id && sync.isCloudFleetKey(sync.workspaceMachineKey)
    }
  }

  private func rebuildPresentation() {
    let quickFilter = quickFilter
    let visible = visibleLaneSnapshots
    let filtered = laneListFilteredSnapshots(
      visible.filter(quickFilter.matches),
      scope: quickFilter.scope,
      searchText: searchText,
      pinnedLaneIds: pinnedLaneIds
    )
    // Every lane the list can show counts: this machine's, then the other
    // machines' the machine filter keeps.
    let remoteCounted = remoteLanes.machines.flatMap { machine -> [LaneListSnapshot] in
      machineFilterKeeps(machine.machineKey) ? machine.snapshots : []
    }
    let counted = (showsWorkspaceMachineLanes ? visible : []) + remoteCounted
    var counts: [LaneQuickFilter: Int] = [:]
    for filter in LaneQuickFilter.allCases {
      counts[filter] = counted.reduce(0) { $0 + (filter.matches($1) ? 1 : 0) }
    }
    let remoteFilteredForGrouping = remoteLanes.machines
      .filter { machineFilterKeeps($0.machineKey) }
      .flatMap { machine in
        laneListFilteredSnapshots(
          machine.snapshots.filter(quickFilter.matches),
          scope: quickFilter.scope,
          searchText: searchText,
          pinnedLaneIds: pinnedLaneIds
        )
      }
    // The same PR per lane the rows show, GitHub-only PRs included, so a
    // lane's group never contradicts its row.
    let prTags = lanePrTagByLaneId(
      snapshots: laneSnapshots,
      pullRequests: pullRequests,
      githubPrs: sync.laneGithubPrItems
    )
    let grouping = buildLaneStateGrouping(
      snapshots: (showsWorkspaceMachineLanes ? filtered : []) + remoteFilteredForGrouping,
      pullRequests: pullRequests,
      prTagsByLaneId: prTags
    )
    let next = LaneListPresentation(
      filteredSnapshots: filtered,
      orderedSnapshots: laneListDisplayOrder(filtered),
      lanePrTagsByLaneId: prTags,
      quickFilterCounts: counts,
      stateGrouping: grouping
    )
    guard next != presentation else { return }
    presentation = next
  }
}

// MARK: - Changes the computer has not confirmed yet

/// One change to a lane: how it looks, and the command that makes it.
struct LaneChange {
  let laneId: String
  /// The toast's headline when the computer refuses it.
  let failure: String
  /// Leaves a lane that already has the change as it is.
  let draw: (inout LaneSummary) -> Void
  let send: @MainActor () async throws -> Void
}

/// `place` is where the lane was as the person was shown the action; an id that
/// could mean two copies has none, and the change says so.
func laneArchiveChange(_ laneId: String, archived: Bool, at place: Result<SyncPlace, Error>, sync: SyncService) -> LaneChange {
  LaneChange(
    laneId: laneId,
    failure: archived ? "Couldn’t archive the lane" : "Couldn’t restore the lane",
    draw: { lane in
      if !archived {
        lane.archivedAt = nil
      } else if lane.archivedAt == nil {
        lane.archivedAt = ISO8601DateFormatter().string(from: Date())
      }
    },
    send: {
      if archived {
        try await sync.archiveLane(laneId, at: place.get())
      } else {
        try await sync.unarchiveLane(laneId, at: place.get())
      }
    }
  )
}

/// Lane changes the person made here (archive, colour, tags) that the lane's
/// computer has not answered for. They are drawn over the rows, so a tap shows
/// at once and an older read never brings the old state back.
@MainActor
@Observable
final class LaneEdits {
  static let shared = LaneEdits()

  private struct Edit {
    let id = UUID()
    let laneId: String
    let draw: (inout LaneSummary) -> Void
    /// The computer did it; only reading it back is left.
    var isDone = false
  }

  /// Oldest first: a later change of the same lane is drawn over an earlier one.
  private var edits: [Edit] = []
  /// Sent after `edits` changed, for the list, which keeps built rows.
  @ObservationIgnored let changed = PassthroughSubject<Void, Never>()

  /// Shows the change now and sends it. `reread` reads the lane's rows again
  /// and says whether that worked: only then is the change no longer drawn. A
  /// refusal takes it back and hands a toast to `failed`.
  func perform(
    _ change: LaneChange,
    reread: @escaping @MainActor () async -> Bool,
    failed: @escaping @MainActor (ADEToastMessage) -> Void
  ) {
    let edit = Edit(laneId: change.laneId, draw: change.draw)
    edits.append(edit)
    changed.send()
    Task {
      do {
        try await change.send()
      } catch {
        drop(edit.id)
        guard !(error is CancellationError) else { return }
        ADEHaptics.error()
        failed(ADEToastMessage(text: change.failure, kind: .failure, detail: SyncUserFacingError.message(for: error)))
        return
      }
      if let index = edits.firstIndex(where: { $0.id == edit.id }) { edits[index].isDone = true }
      if await reread() { drop(edit.id) }
    }
  }

  /// Rows were read: a done change they show already is theirs from now on.
  func settle(with snapshots: [LaneListSnapshot]) {
    guard edits.contains(where: \.isDone) else { return }
    for snapshot in snapshots {
      edits.removeAll { edit in
        guard edit.isDone, edit.laneId == snapshot.lane.id else { return false }
        var drawn = snapshot.lane
        edit.draw(&drawn)
        return drawn == snapshot.lane
      }
    }
  }

  private func drop(_ id: UUID) {
    edits.removeAll { $0.id == id }
    changed.send()
  }

  func applied(to lane: LaneSummary) -> LaneSummary {
    guard edits.contains(where: { $0.laneId == lane.id }) else { return lane }
    var next = lane
    for edit in edits where edit.laneId == lane.id { edit.draw(&next) }
    return next
  }

  func applied(to snapshots: [LaneListSnapshot]) -> [LaneListSnapshot] {
    guard !edits.isEmpty else { return snapshots }
    return snapshots.map { snapshot in
      var next = snapshot
      next.lane = applied(to: snapshot.lane)
      return next
    }
  }
}
