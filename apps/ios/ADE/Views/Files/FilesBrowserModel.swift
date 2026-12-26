import Combine
import SwiftUI

/// Where the Files tab was left. Kept across a launch.
struct FilesTabRoute: Codable, Equatable {
  var workspaceId: String?
  /// The open file, whether its changes show, and the first line on screen.
  var path: String?
  var showsChanges: Bool?
  var line: Int?
  /// The tree's open folders and its first row on screen.
  var folders: [String]?
  var topRow: String?
  /// The file in the wide window's second group.
  var side: Side?
  /// The other computers' lanes these files are in. No list of those is saved
  /// on this phone: a launch lists these until their computer answers.
  var remoteLanes: [FilesRemoteLane]?

  struct Side: Codable, Equatable {
    var workspaceId: String
    var path: String
    var showsChanges: Bool?
    var line: Int?
  }
}

/// A lane of another computer, whose files are a workspace. A lane's workspace
/// id is its (namespaced) lane id, so reads of it route to that computer
/// (`SyncService.remoteWorkspaceFileRoute`).
struct FilesRemoteLane: Codable, Equatable {
  var lane: LaneSummary
  var machineName: String?
  /// The copy of the project it is in (`FilesWorkspace.checkoutProjectId`).
  var checkoutProjectId: String?
  var copyFolder: String?

  var machineKey: String? { workParseRemoteLaneId(lane.id)?.machineKey }

  var workspace: FilesWorkspace {
    FilesWorkspace(
      id: lane.id,
      kind: lane.laneType == "primary" ? "primary" : "worktree",
      laneId: lane.id,
      name: lane.name,
      branchRef: lane.branchRef,
      rootPath: lane.worktreePath,
      isReadOnlyByDefault: false,
      machineName: machineName,
      checkoutProjectId: checkoutProjectId,
      copyFolder: copyFolder
    )
  }

  /// For the saved place: an issue's text can be long, and Files draws none.
  var withoutIssues: FilesRemoteLane {
    var next = self
    next.lane.linearIssue = nil
    next.lane.linearIssueLinks = nil
    return next
  }
}

/// What the Files browser lists and what is open in it.
///
/// It opens on what this phone already knows: the browser as it was left in
/// the project, else the workspaces and the folders saved in the phone's
/// database. Reads replace those in place.
@MainActor
final class FilesBrowserModel: ObservableObject {
  struct Shown: Equatable {
    /// This machine's workspaces and lanes, and the other machines', kept
    /// apart so a cached repaint never drops the other machines' rows.
    var localWorkspaces: [FilesWorkspace] = []
    var localLanes: [LaneSummary] = []
    var remoteLanes: [FilesRemoteLane] = []
    var workspaces: [FilesWorkspace] = []
    var lanes: [LaneSummary] = []
    var selectedWorkspaceId: String?
    var navigationPath: [FilesRoute] = []
    /// The file marked in the tree.
    var selectedFileTransitionPath: String?
    /// Every machine has been asked once: only then is a missing workspace gone.
    var hasLoadedWorkspaces = false
    /// The second group's file, as it is kept in memory. Drawn from `window`.
    fileprivate var side: DuoFilesEditorRef?

    mutating func merge() {
      let merged = localWorkspaces + remoteLanes.map(\.workspace)
      if workspaces != merged { workspaces = merged }
      let mergedLanes = localLanes + remoteLanes.map(\.lane)
      if lanes != mergedLanes { lanes = mergedLanes }
    }

    /// What the other machines answered, by machine. One that did not answer
    /// said nothing: its lanes stay while it is listed, and the ones with an
    /// open file (`inUse`) until it says that they are gone.
    mutating func takeRemote(_ answers: [String: [FilesRemoteLane]], listed: [String], inUse: Set<String>) {
      var next = listed.flatMap { key in answers[key] ?? remoteLanes.filter { $0.machineKey == key } }
      next += remoteLanes.filter { kept in
        guard inUse.contains(kept.lane.id), let key = kept.machineKey else { return false }
        return answers[key] == nil && !listed.contains(key)
      }
      remoteLanes = next
    }

    /// The new ids of `ids`, workspaces of the lists in `previous`, that these
    /// lists have under another id: the same lane of the same copy.
    func newIds(of ids: Set<String>, in previous: Shown) -> [String: String] {
      var moved: [String: String] = [:]
      for id in ids where isWorkRemoteLaneId(id) {
        let checkout = previous.remoteLanes.first { $0.lane.id == id }?.checkoutProjectId
        guard let now = filesWorkspace(ofLane: id, checkoutProjectId: checkout, in: workspaces), now.id != id else { continue }
        moved[id] = now.id
      }
      return moved
    }

    mutating func follow(_ moved: [String: String]) {
      guard !moved.isEmpty else { return }
      if let selected = selectedWorkspaceId { selectedWorkspaceId = moved[selected] ?? selected }
      navigationPath = navigationPath.map { route in
        guard case .editor(let workspaceId, let path, let line) = route, let now = moved[workspaceId] else { return route }
        return .editor(workspaceId: now, relativePath: path, focusLine: line)
      }
    }
  }

  @Published var shown = Shown() {
    didSet {
      if !waitingPlaces.isEmpty { placeListedFiles(in: shown.workspaces) }
      remember()
      if shown.navigationPath != oldValue.navigationPath || shown.selectedWorkspaceId != oldValue.selectedWorkspaceId {
        // Another file is open: the last launch's place was not for it.
        if !isRestoring { waitingPlaces = [] }
        // No file is open: the second group goes with the first.
        if shown.navigationPath.isEmpty { window.side = nil }
        saveRoute()
      }
    }
  }
  let tree: FilesTreeModel
  /// The wide window's groups and its tree toggle.
  let window = DuoFilesWindowPlace()

  private let sync: SyncService
  private let preferredLaneId: String?
  /// The browser's name in memory. Nil for a fixture, which opens where it is
  /// told to.
  private let screen: String?
  /// The tab opens where it was left after a launch; a chat's pane does not.
  private let isTab: Bool
  /// The project the rows belong to (`SyncService.screenScope`).
  private var scope: String
  private var folder: String?
  private var subscriptions: Set<AnyCancellable> = []

  /// A file of the last launch, while its workspace is not listed: the line and
  /// the mode it opens with then.
  private struct WaitingPlace {
    let slot: FilesEditorSlot
    let workspaceId: String
    let path: String
    let showsChanges: Bool?
    let line: Int?
  }
  private var waitingPlaces: [WaitingPlace] = []
  /// What was left is being put back, which is not the person's own change.
  private var isRestoring = false

  init(
    sync: SyncService,
    preferredLaneId: String?,
    embeddedInPane: Bool,
    selectedWorkspaceId: String?,
    navigationPath: [FilesRoute],
    selectedFileTransitionPath: String?
  ) {
    let isFixture = selectedWorkspaceId != nil || !navigationPath.isEmpty
    self.sync = sync
    self.preferredLaneId = preferredLaneId
    screen = isFixture ? nil : embeddedInPane ? "files-pane:\(preferredLaneId ?? "")" : Self.tabScreen
    isTab = !isFixture && !embeddedInPane
    scope = sync.screenScope
    folder = sync.openFolderKey
    tree = screen.flatMap {
      ScreenMemory.shared.value("\($0):tree", scope: sync.screenScope, as: FilesTreeModel.self)
    } ?? FilesTreeModel()
    tree.attach(sync)
    showScope(
      Shown(
        selectedWorkspaceId: selectedWorkspaceId,
        navigationPath: navigationPath,
        selectedFileTransitionPath: selectedFileTransitionPath
      )
    )
    // The tree is part of this screen: its changes are its own.
    tree.objectWillChange
      .sink { [weak self] in self?.objectWillChange.send() }
      .store(in: &subscriptions)
    window.sideChanged = { [weak self] in
      guard let self, !isRestoring else { return }
      remember()
      saveRoute()
    }
  }

  var selectedWorkspace: FilesWorkspace? {
    shown.workspaces.first(where: { $0.id == shown.selectedWorkspaceId }) ?? shown.workspaces.first
  }

  /// The workspaces of the open files, and the one whose tree is shown.
  var workspacesInUse: Set<String> {
    var ids: Set<String> = []
    if let selected = shown.selectedWorkspaceId { ids.insert(selected) }
    if case .editor(let workspaceId, _, _)? = shown.navigationPath.last { ids.insert(workspaceId) }
    if let side = window.side { ids.insert(side.workspaceId) }
    return ids
  }

  /// The lists as the machines tell them now. A workspace in use that has a new
  /// id (`moved`) keeps its tree, its open files and their place.
  func show(_ next: Shown, moved: [String: String]) {
    guard !moved.isEmpty else {
      if shown != next { shown = next }
      return
    }
    isRestoring = true
    defer { isRestoring = false }
    var places = waitingPlaces.filter { moved[$0.workspaceId] == nil }
    func keepPlace(of path: String, in workspaceId: String, slot: FilesEditorSlot) {
      guard let now = moved[workspaceId] else { return }
      let place = place(of: path, in: workspaceId, slot: slot)
      places.append(WaitingPlace(slot: slot, workspaceId: now, path: path, showsChanges: place.showsChanges, line: place.line))
    }
    if case .editor(let workspaceId, let path, _)? = shown.navigationPath.last {
      keepPlace(of: path, in: workspaceId, slot: .main)
    }
    if let side = window.side {
      keepPlace(of: side.path, in: side.workspaceId, slot: .side)
      if let now = moved[side.workspaceId] { window.side = DuoFilesEditorRef(workspaceId: now, path: side.path) }
    }
    for (old, now) in moved { tree.move(old, to: now) }
    waitingPlaces = places
    shown = next
  }

  /// Another project is open: the browser as it was left there, never the
  /// files of the project before. False when it is the same project under a
  /// new id.
  @discardableResult
  func adopt(scope next: String) -> Bool {
    guard next != scope else { return false }
    let previous = folder
    folder = sync.openFolderKey
    if folder != nil, folder == previous {
      scope = next
      remember()
      return false
    }
    // Nothing of the old project may be saved under the new one.
    scope = next
    showScope(Shown())
    return true
  }

  private func showScope(_ start: Shown) {
    isRestoring = true
    defer { isRestoring = false }
    waitingPlaces = []
    window.reset()
    var next = start
    let kept: Shown? = screen.flatMap { ScreenMemory.shared.value($0, scope: scope) }
    if let kept {
      next = kept
      next.side = nil
    } else if let saved = sync.firstFrameRead({ ($0.listWorkspaces(), $0.fetchLanes(includeArchived: false)) })?.value {
      next.localWorkspaces = saved.0
      next.localLanes = saved.1
      next.merge()
    }
    // The saved route first: it moves with the project when a computer's copy
    // of it opens, and the lists kept in memory do not.
    let saved: FilesTabRoute? = isTab ? AppRestorationStore.shared.route(.files, scope: scope) : nil
    let route = saved.map { ownIds($0, among: next.localWorkspaces) }
    if let route, let workspaceId = route.workspaceId, kept == nil || !isOpen(route, in: next) {
      next.selectedWorkspaceId = workspaceId
      next.navigationPath = []
      next.selectedFileTransitionPath = nil
      next.remoteLanes += (route.remoteLanes ?? []).filter { saved in
        !next.workspaces.contains { $0.id == saved.lane.id }
      }
      next.merge()
      restore(route, in: workspaceId, to: &next)
    } else if let kept {
      window.side = kept.side
    } else {
      next.selectedWorkspaceId = next.selectedWorkspaceId
        ?? preferredLaneId.flatMap { filesWorkspace(ofLane: $0, in: next.workspaces)?.id }
        ?? next.workspaces.first?.id
    }
    // The workspace drawn, which is the first one while the selected one is
    // another machine's and not listed yet.
    let drawn = next.workspaces.first(where: { $0.id == next.selectedWorkspaceId }) ?? next.workspaces.first
    if let drawn { tree.open(drawn.id) }
    if screen == nil, case .editor(let workspaceId, let path, _)? = next.navigationPath.last {
      tree.reveal(path, isDirectory: false, in: workspaceId)
    }
    shown = next
  }

  private static let tabScreen = "files-tab"

  /// The tab opens on a file, not on its list.
  static func opensOnPage(_ sync: SyncService) -> Bool {
    let scope = sync.screenScope
    if AppRestorationStore.shared.route(.files, scope: scope, as: FilesTabRoute.self)?.path != nil { return true }
    let kept: Shown? = ScreenMemory.shared.value(tabScreen, scope: scope)
    return kept?.navigationPath.isEmpty == false
  }

  private func isOpen(_ route: FilesTabRoute, in shown: Shown) -> Bool {
    var path: String?
    if case .editor(_, let open, _)? = shown.navigationPath.last { path = open }
    return route.workspaceId == shown.selectedWorkspaceId && route.path == path
  }

  /// A workspace of another computer names it. Once the project is open on that
  /// computer, its workspaces go by their own ids; those of its other checkouts
  /// keep naming it.
  private func ownIds(_ route: FilesTabRoute, among local: [FilesWorkspace]) -> FilesTabRoute {
    func own(_ workspaceId: String) -> String { ownId(workspaceId, among: local) ?? workspaceId }
    var next = route
    next.workspaceId = route.workspaceId.map(own)
    if let side = route.side { next.side?.workspaceId = own(side.workspaceId) }
    next.remoteLanes = route.remoteLanes?.filter { sync.ownLaneId($0.lane.id) == nil }
    return next
  }

  /// The open project's own workspace id of one that names its computer.
  private func ownId(_ workspaceId: String, among local: [FilesWorkspace]) -> String? {
    guard let laneId = sync.ownLaneId(workspaceId) else { return nil }
    return local.first { $0.laneId == laneId }?.id ?? laneId
  }

  /// The computer has told which copies it has (`SyncService.ownLaneId`): what
  /// is open here goes by its own id from now on.
  func takeOwnIds() {
    var next = shown
    var moved: [String: String] = [:]
    for id in workspacesInUse { moved[id] = ownId(id, among: next.localWorkspaces) }
    next.remoteLanes.removeAll { sync.ownLaneId($0.lane.id) != nil }
    next.merge()
    next.follow(moved)
    show(next, moved: moved)
  }

  private func restore(_ route: FilesTabRoute, in workspaceId: String, to next: inout Shown) {
    tree.restore(folders: route.folders ?? [], topRow: route.topRow, revealed: route.path, in: workspaceId)
    guard let path = route.path else { return }
    next.navigationPath = [.editor(workspaceId: workspaceId, relativePath: path, focusLine: nil)]
    next.selectedFileTransitionPath = path
    waitingPlaces = [
      WaitingPlace(slot: .main, workspaceId: workspaceId, path: path, showsChanges: route.showsChanges, line: route.line)
    ]
    if let side = route.side {
      window.side = DuoFilesEditorRef(workspaceId: side.workspaceId, path: side.path)
      waitingPlaces.append(
        WaitingPlace(slot: .side, workspaceId: side.workspaceId, path: side.path, showsChanges: side.showsChanges, line: side.line)
      )
    }
    placeListedFiles(in: next.workspaces)
  }

  /// Before the page is built: it opens on its line, in its mode.
  private func placeListedFiles(in workspaces: [FilesWorkspace]) {
    let listed = waitingPlaces.filter { waiting in workspaces.contains { $0.id == waiting.workspaceId } }
    guard !listed.isEmpty else { return }
    waitingPlaces.removeAll { waiting in workspaces.contains { $0.id == waiting.workspaceId } }
    for waiting in listed {
      guard let workspace = workspaces.first(where: { $0.id == waiting.workspaceId }) else { continue }
      let page = FilesDetailModel.opening(waiting.path, in: workspace, slot: waiting.slot, focusLine: nil, sync: sync)
      page.place.line = waiting.line
      if waiting.showsChanges == true { page.mode = .diff }
    }
  }

  private func place(of path: String, in workspaceId: String, slot: FilesEditorSlot) -> (showsChanges: Bool?, line: Int?) {
    if let page = FilesDetailModel.kept(path, workspaceId: workspaceId, slot: slot, scope: scope) {
      return (page.mode == .diff ? true : nil, page.place.line)
    }
    let waiting = waitingPlaces.first { $0.slot == slot && $0.workspaceId == workspaceId && $0.path == path }
    return (waiting?.showsChanges, waiting?.line)
  }

  /// Saves where the tab is for a later launch. Called when what is open
  /// changes and when the tab or the app leaves the screen: a scroll changes
  /// nothing here by itself.
  func saveRoute() {
    guard isTab else { return }
    guard let workspaceId = shown.selectedWorkspaceId else { return }
    var route = FilesTabRoute(workspaceId: workspaceId)
    if case .editor(let fileWorkspaceId, let path, _)? = shown.navigationPath.last, fileWorkspaceId == workspaceId {
      route.path = path
      (route.showsChanges, route.line) = place(of: path, in: workspaceId, slot: .main)
      if let side = window.side {
        let place = place(of: side.path, in: side.workspaceId, slot: .side)
        route.side = FilesTabRoute.Side(
          workspaceId: side.workspaceId, path: side.path, showsChanges: place.showsChanges, line: place.line
        )
      }
    }
    let place = tree.savedPlace(in: workspaceId)
    route.folders = place.folders.isEmpty ? nil : place.folders
    route.topRow = place.topRow
    let inUse = workspacesInUse
    let remoteLanes = shown.remoteLanes.filter { inUse.contains($0.lane.id) }.map(\.withoutIssues)
    route.remoteLanes = remoteLanes.isEmpty ? nil : remoteLanes
    AppRestorationStore.shared.setRoute(route, for: .files, scope: scope)
  }

  private func remember() {
    guard let screen else { return }
    var kept = shown
    kept.side = window.side
    ScreenMemory.shared.store(kept, screen, scope: scope)
    ScreenMemory.shared.store(tree, "\(screen):tree", scope: scope)
  }
}

/// The wide Files window's own choices. They outlive the window: a fold takes
/// it down and unfolding builds it again.
@MainActor
final class DuoFilesWindowPlace: ObservableObject {
  /// The second group's file ("Open to the Side"). Nil for one group.
  @Published var side: DuoFilesEditorRef? {
    didSet {
      if side != oldValue { sideChanged?() }
    }
  }
  /// For the browser, which keeps the second group with the first one's file.
  var sideChanged: (() -> Void)?
  @Published var sideFocused = false
  /// The user's tree toggle. Nil follows the layout's default.
  @Published var treeShownChoice: Bool?

  init(side: DuoFilesEditorRef? = nil) {
    self.side = side
  }

  func reset() {
    side = nil
    sideFocused = false
    treeShownChoice = nil
  }
}
