import Combine
import SwiftUI
import UIKit

// What the Work screen opens with, and how its list keeps its place.

/// The project the rows on screen were built for, from a finished read of it.
struct WorkListPresented: Equatable {
  /// `SyncService.screenScope`. Nil, or another project's: nothing was read
  /// for the open one yet, so its list says nothing about how many chats it has.
  var scope: String?
  /// That read found no chats. Later reads keep it, so "No chats" never turns
  /// back into a loading state.
  var isEmpty = false
}

/// The Work list as it was last shown in one project, for its next first frame
/// (`ScreenMemory`).
struct WorkListMemory {
  private static let screen = "work-list"
  /// The rows under the account project's own id, whichever copy showed them.
  private static let sharedScreen = "work-list-any-copy"

  /// Whose database rows these are. Nil for a project no computer's copy
  /// shows, whose rows come from the rosters.
  var projectId: String?
  var sessions: [TerminalSessionSummary] = []
  var lanes: [LaneSummary] = []
  var archivedLanes: [LaneSummary] = []
  var chatSummaries: [String: AgentChatSessionSummary] = [:]
  var pullRequests: [PullRequestListItem] = []
  var presentation = WorkRootSessionPresentation.empty
  var presented = WorkListPresented()

  /// The open project's list. When only another copy of it was shown (the
  /// account's, or another computer's), that copy's rows are drawn until this
  /// one's are read, and are never taken for its data.
  @MainActor
  static func recall(_ sync: SyncService) -> WorkListMemory? {
    if let own = ScreenMemory.shared.value(screen, scope: sync.screenScope, as: WorkListMemory.self) { return own }
    guard let shared = sharedScope(sync),
          let presentation = ScreenMemory.shared.value(sharedScreen, scope: shared, as: WorkRootSessionPresentation.self)
    else { return nil }
    return WorkListMemory(presentation: presentation)
  }

  /// After a launch, or on the first visit to a project, nothing is in memory:
  /// the list the phone's database has. Nil when that would hold up the first
  /// frame, or says there are no chats: the list's own read decides that.
  @MainActor
  static func readForFirstFrame(_ sync: SyncService, view: WorkProjectViewState) -> WorkListMemory? {
    #if DEBUG
    if WorkRootPreviewFixture.active != nil { return nil }
    #endif
    guard let projectId = sync.activeProjectId, let rows = sync.workListProjectionForFirstFrame() else { return nil }
    let chats = WorkListSavedChats.read(scope: sync.screenScope)
    let input = WorkRootPresentationBuildInput(firstFrameOf: rows, chats: chats, sync: sync, view: view)
    let built = workPrepareAndBuildRootSessionPresentation(input: input)
    guard !built.presentation.mergedSessions.isEmpty else { return nil }
    return WorkListMemory(
      projectId: projectId,
      sessions: rows.sessions,
      lanes: rows.lanes,
      archivedLanes: rows.archivedLanes,
      chatSummaries: chats,
      pullRequests: rows.pullRequests,
      presentation: built.presentation,
      presented: WorkListPresented(scope: sync.screenScope)
    )
  }

  @MainActor
  func store(_ sync: SyncService) {
    // Rows of the project just left are not the open one's list.
    if let projectId, projectId != sync.activeProjectId { return }
    ScreenMemory.shared.store(self, Self.screen, scope: sync.screenScope)
    if projectId != nil { WorkListSavedChats.note(self, scope: sync.screenScope) }
    if let shared = Self.sharedScope(sync) {
      ScreenMemory.shared.store(presentation, Self.sharedScreen, scope: shared)
    }
  }

  @MainActor
  private static func sharedScope(_ sync: SyncService) -> String? {
    (sync.activeAccountProjectId ?? sync.accountProjectForActiveProject()?.id).map { "account-project:\($0)" }
  }
}

/// Another computer's chat left open in Work. The focused computer's open chat
/// is saved with the project (`SyncService.persistOpenWorkSessionRoute`).
struct WorkSavedRemoteChat: Codable, Equatable {
  let sessionId: String
  let machineKey: String
  /// The copy of the project it is in. Nil when an older version saved it.
  var projectId: String?
}

/// The chat Work opens on with its first frame: the one the last session left
/// open, or the one of a link that Work is made for (an outside tap that closes
/// the Hub). Both of Work's views read it in the update that mounts them and
/// must get the same page, so it is decided once and dropped on the next turn.
@MainActor
enum WorkLaunchChat {
  struct Restored {
    let route: WorkSessionRoute
    let session: TerminalSessionSummary
  }

  private static var isDecided = false
  private static var restored: Restored?

  /// Work was not opened yet, and has a chat to reopen.
  static func isWaiting(_ sync: SyncService) -> Bool {
    guard !isDecided else { return false }
    return sync.hasRestoredWorkSession
      || AppRestorationStore.shared.route(.work, scope: sync.openProjectScope, as: WorkSavedRemoteChat.self) != nil
  }

  static func current() -> Restored? {
    if let restored { return restored }
    guard let sync = SyncService.shared else { return nil }
    restored = isDecided ? linked(sync) : decide(sync)
    isDecided = true
    if restored != nil {
      DispatchQueue.main.async { restored = nil }
    }
    return restored
  }

  /// The pushed page of a phone. A wide display shows the chat in its column.
  static func path() -> NavigationPath {
    guard let restored = current(), !startsWide else { return NavigationPath() }
    return NavigationPath([restored.route])
  }

  private static func decide(_ sync: SyncService) -> Restored? {
    guard !sync.projectHubPresented else { return nil }
    let sessionId = sync.takeRestoredWorkSessionId()
    // Opened by a link: that is where the person goes.
    if let linked = linked(sync) { return linked }
    guard sync.requestedWorkSessionNavigation == nil, sync.requestedWorkLaneNavigation == nil else { return nil }
    if let sessionId {
      if let session = sync.localSession(id: sessionId) {
        return Restored(route: WorkSessionRoute(sessionId: sessionId), session: session)
      }
      // The chat is gone from this phone: the next launch must not look again.
      DispatchQueue.main.async { sync.clearOpenWorkSessionRoute() }
      return nil
    }
    // Another computer's chat, only from what the phone already lists: a launch
    // changes no computer and wakes none.
    guard let saved: WorkSavedRemoteChat = AppRestorationStore.shared.route(.work, scope: sync.openProjectScope),
          let found = sync.workShownRemoteChat(
            sessionId: saved.sessionId, machineKey: saved.machineKey, projectId: saved.projectId
          )
    else { return nil }
    let rootPath = found.repo.rootPath.flatMap { $0.isEmpty ? nil : $0 }
    return Restored(
      route: WorkSessionRoute(
        sessionId: saved.sessionId,
        remoteChat: WorkChatCrossProjectContext(
          projectId: found.repo.projectId,
          projectRootPath: rootPath,
          displayName: "",
          machineKey: found.repo.machineKey
        )
      ),
      session: workRemoteChatRow(found.chat, in: found.repo)
    )
  }

  /// The chat of an outside tap, when nothing has to be asked first. Work's own
  /// handler then finds it on screen, and ends the request.
  static func linked(_ sync: SyncService) -> Restored? {
    guard !sync.projectHubPresented,
          let request = sync.requestedWorkSessionNavigation, request.origin == .external,
          request.laneId.flatMap(workParseRemoteLaneId) == nil,
          sync.opensAtOnce(request), sync.navigationDestination(request) == .activeWork,
          let session = sync.localSession(id: request.sessionId)
    else { return nil }
    return Restored(route: WorkSessionRoute(sessionId: request.sessionId), session: session)
  }

  /// `\.duoLayout` is not readable before the first frame. A wrong answer is
  /// put right with the first layout (`handleDuoWidthChange`).
  private static var startsWide: Bool {
    let scenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
    guard let traits = scenes.first?.traitCollection else { return false }
    return traits.horizontalSizeClass == .regular && traits.verticalSizeClass == .regular
  }
}

/// What Work mounts with, read once: the project's list as last shown, its
/// filters, and the chat a launch reopens. It also holds what the list last
/// drew from while a page covers it.
@MainActor
final class WorkListStart: ObservableObject {
  private(set) var memory: WorkListMemory?
  let viewState: WorkProjectViewState
  let viewStateScope: String?
  let openRoute: WorkSessionRoute?
  /// The row the list was left on before a launch.
  let listRow: SavedListRow?
  /// Work is the tab on screen. For work that runs on its own time; what draws
  /// or restarts with the tab reads `\.tabIsActive`.
  var tabIsActive = true
  private let openSession: TerminalSessionSummary?
  private var shownInputs: WorkHeapBoxed<WorkRootSyncInputs>?
  /// The newest, which a row's actions read: they keep the list that made them.
  private(set) var lastInputs: WorkHeapBoxed<WorkRootSyncInputs>?

  init() {
    let sync = SyncService.shared
    viewStateScope = sync?.workViewStateScope
    let view = WorkViewStateStore.load(scope: viewStateScope)
    viewState = view
    listRow = sync.flatMap { AppRestorationStore.shared.route(.workList, scope: $0.openProjectScope) }
    memory = sync.flatMap {
      WorkListMemory.recall($0) ?? .readForFirstFrame($0, view: view)
    }
    let chat = WorkLaunchChat.current()
    openRoute = chat?.route
    openSession = chat?.session
    // Only the first frame reads it.
    DispatchQueue.main.async { [weak self] in self?.memory = nil }
  }

  /// The row of the chat a launch reopened, until the list has its own.
  func restoredSession(_ sessionId: String) -> TerminalSessionSummary? {
    openSession?.id == sessionId ? openSession : nil
  }

  /// The same box while nothing in it changed.
  func inputs(_ sync: SyncService, fleet: MachineFleet, listVisible: Bool) -> WorkHeapBoxed<WorkRootSyncInputs> {
    let held = shownInputs?.wrappedValue
    let next = WorkRootSyncInputs(
      sync,
      fleet: fleet,
      listVisible: listVisible,
      held: held?.openScope == sync.openProjectScope ? held : nil
    )
    let box = [lastInputs, shownInputs].lazy.compactMap { $0 }.first { $0.wrappedValue == next }
      ?? WorkHeapBoxed(wrappedValue: next)
    lastInputs = box
    if listVisible { shownInputs = box }
    return box
  }
}

extension SyncService {
  /// Whose filters and folds the Work list uses (`WorkViewStateStore`).
  var workViewStateScope: String? {
    WorkViewStateStore.scopeKey(
      projectId: activeProjectId,
      hostIdentity: activeProjectHostIdentity,
      openScope: openProjectScope
    )
  }

  /// `listedRemoteChat` for the rows Work shows, which stay longer after their
  /// computer's link drops. Two copies can have a chat with this id, so a caller
  /// that knows the copy names it. A DAEX Cloud computer has one copy, whose
  /// saved rows can name another project id than its live ones.
  func workShownRemoteChat(
    sessionId: String,
    machineKey: String? = nil,
    projectId: String? = nil
  ) -> (repo: WorkRemoteMachineRepo, chat: RemoteRosterChat)? {
    let projectId = isCloudFleetKey(machineKey) ? nil : projectId
    for repo in shownRemoteReposForActiveProject()
    where (machineKey ?? repo.machineKey) == repo.machineKey && (projectId ?? repo.projectId) == repo.projectId {
      if let chat = repo.chats.first(where: { $0.id == sessionId }) { return (repo, chat) }
    }
    return nil
  }
}

/// What is open in Work, for the one place that saves it.
struct WorkOpenRouteKey: Equatable {
  let route: WorkSessionRoute?
  let hubPresented: Bool
  let scope: String?
}

/// The person's own choices of what the list shows. A build for a change here
/// is shown at once; one for new data waits for more of it, and for the list
/// to rest.
struct WorkListChoices: Equatable {
  let laneId: String
  let status: String
  let machines: String
  let organization: String
  let foldBusyLanes: Bool
  let pinnedLanes: LanePins
  let archived: String
}

/// One cell of a group: a chat's row, or the shells filed under it. One view
/// each, so the List can count a group's cells without building them.
enum WorkListCell: Identifiable {
  case row(TerminalSessionSummary)
  case shells(WorkShellDrawer, under: String)

  var id: String {
    switch self {
    case .row(let session): return session.id
    case .shells(_, let parentId): return "shells:\(parentId)"
    }
  }
}

/// The same for a Workstream Group, whose cells also know their neighbours.
struct WorkStreamListCell: Identifiable {
  let item: WorkStreamGroupItem
  let shells: WorkShellDrawer?
  let isFirst: Bool
  let isLast: Bool
  let nextIsRow: Bool

  var id: String { shells == nil ? item.id : "shells:\(item.id)" }
}

/// What a chat's computer offers for it, as the row menu shows it.
struct WorkRowCapabilities {
  let lifecycle: Bool
  let snooze: Bool
  let deleteSession: Bool
  let restart: Bool
  let localHandoff: Bool
  let spawnKind: Bool
  let generateNames: Bool
  let tag: Bool
  let autoHandoff: Bool
  let workGroups: Bool
  let fallbackChain: Bool
  let crossMachineHandoff: Bool
  let crossMachineCancel: Bool
  let crossMachineRetry: Bool

  /// While its DAEX Cloud computer rests, the account takes some of these (or
  /// they wake it first), and everything else in the menu needs the computer.
  @MainActor
  init(_ sync: SyncService, sessionId: String, rest: CloudSessionRest?) {
    let live = rest == nil
    let asleep = rest == .asleep
    lifecycle = !live || sync.supportsChatRemoteAction("session.settleSessions", sessionId: sessionId)
    snooze = !live || sync.supportsChatRemoteAction("session.snoozeSession", sessionId: sessionId)
    deleteSession = !live || sync.canInvokeChatRemoteAction("work.deleteSession", sessionId: sessionId)
    restart = asleep || (live && sync.canInvokeChatRemoteAction("chat.restartSession", sessionId: sessionId))
    localHandoff = asleep || (live && sync.canInvokeChatRemoteAction("chat.handoff", sessionId: sessionId))
    spawnKind = live && sync.supportsChatRemoteAction("chat.setSpawnKind", sessionId: sessionId)
    generateNames = live && sync.canInvokeChatRemoteAction("chat.regenerateSessionMetadata", sessionId: sessionId)
    tag = live && sync.canInvokeChatRemoteAction("chat.updateSession", sessionId: sessionId)
    autoHandoff = live && sync.autoHandoffRulesAvailable(sessionId: sessionId)
    workGroups = !live || sync.supportsChatRemoteAction("session.setWorkGroup", sessionId: sessionId)
    fallbackChain = live && sync.canInvokeChatRemoteAction("chat.setFallbackChain", sessionId: sessionId)
    crossMachineHandoff = sync.crossMachineHandoffAvailable(sessionId: sessionId)
    crossMachineCancel = sync.crossMachineHandoffActionAvailable("chat.cancelCrossMachineHandoff", sessionId: sessionId)
    crossMachineRetry = sync.crossMachineHandoffActionAvailable("chat.retryCrossMachineHandoff", sessionId: sessionId)
  }
}

/// `WorkRowCapabilities` for one pass over the list: every chat of a computer
/// has the same answers, so each computer is asked once, not once a row.
@MainActor
final class WorkRowCapabilityTable {
  private var byComputer: [String: WorkRowCapabilities] = [:]

  func startPass() { byComputer.removeAll(keepingCapacity: true) }

  func capabilities(_ sync: SyncService, sessionId: String, rest: CloudSessionRest?) -> WorkRowCapabilities {
    let state: String
    switch rest {
    case nil: state = "live"
    case .asleep?: state = "asleep"
    case .deleted?: state = "deleted"
    }
    let key = "\(state)|\(sync.remoteChatMachineKey(sessionId: sessionId) ?? "")"
    if let known = byComputer[key] { return known }
    let asked = WorkRowCapabilities(sync, sessionId: sessionId, rest: rest)
    byComputer[key] = asked
    return asked
  }
}

/// Keeps the rows the person is looking at where they are while rows above them
/// come, go or trade places. A List keeps its offset, not its rows: a chat that
/// moved up from below pushed everything down by one row.
@MainActor
final class WorkListPlaceKeeper {
  private let rows = NSMapTable<NSString, WorkListRowPlaceView>.strongToWeakObjects()

  fileprivate func note(_ view: WorkListRowPlaceView, for rowId: String) {
    view.rowId = rowId
    rows.setObject(view, forKey: rowId as NSString)
  }

  /// Runs `change`, which moves rows. At the top of the list the rows glide to
  /// their places; further down the first rows in view stay put.
  func moveRows(reduceMotion: Bool, _ change: () -> Void) {
    guard let seen = rowsInView() else {
      withAnimation(reduceMotion ? nil : .snappy(duration: 0.25), change)
      return
    }
    adeWithoutAnimation(change)
    seen.list.window?.layoutIfNeeded()
    restore(seen)
    // Rows that measure themselves can still settle in the next layout.
    DispatchQueue.main.async { [weak self] in self?.restore(seen) }
  }

  /// Where the last scroll ended: the first row in view and its distance from
  /// the top of the list's frame. Nil at the top.
  private var leftOn: (id: String, y: CGFloat)?
  /// Left there before a launch: the rows can come after the first layout.
  private var waitsForRows = false

  init(leftOn saved: SavedListRow?) {
    leftOn = saved.map { ($0.id, $0.y ?? 0) }
    waitsForRows = saved != nil
  }

  func noteRest(scope: String?) {
    waitsForRows = false
    leftOn = rowsInView()?.rows.first
    AppRestorationStore.shared.setRoute(
      leftOn.map { SavedListRow(id: $0.id, y: $0.y) }, for: .workList, scope: scope
    )
  }

  /// The list's first rows came after its first layout.
  fileprivate func rowsArrived(_ proxy: ScrollViewProxy) {
    guard waitsForRows else { return }
    waitsForRows = false
    reopen(proxy)
  }

  /// Puts a list that was built again, or got another width, back on the row
  /// the last one was left on.
  fileprivate func reopen(_ proxy: ScrollViewProxy) {
    guard let leftOn else { return }
    adeWithoutAnimation { proxy.scrollTo(leftOn.id, anchor: .top) }
    // The row has its cell only after the next layout; it goes to its own line
    // then, clear of a pinned lane header.
    DispatchQueue.main.async { [weak self] in
      guard let self, let row = self.rows.object(forKey: leftOn.id as NSString),
            row.window != nil, let list = Self.list(holding: row)
      else { return }
      self.restore(Seen(list: list, rows: [leftOn]))
    }
  }

  private struct Seen {
    let list: UICollectionView
    /// Top to bottom, each with its distance from the top of the list's frame.
    let rows: [(id: String, y: CGFloat)]
  }

  /// Nil at the top of the list, and with no list on screen.
  private func rowsInView() -> Seen? {
    guard let list = rows.objectEnumerator()?.compactMap({ ($0 as? UIView).flatMap(Self.list(holding:)) })
            .first(where: { $0.window != nil }),
          list.contentOffset.y > 1 - list.adjustedContentInset.top
    else { return nil }
    let top = list.adjustedContentInset.top
    let bottom = list.bounds.height - list.adjustedContentInset.bottom
    var inView: [(id: String, y: CGFloat)] = []
    for case let id as NSString in rows.keyEnumerator() {
      guard let frame = frame(of: id as String, in: list) else { continue }
      if frame.maxY > top, frame.minY < bottom { inView.append((id as String, frame.minY)) }
    }
    guard !inView.isEmpty else { return nil }
    return Seen(list: list, rows: inView.sorted { $0.y < $1.y })
  }

  private func restore(_ seen: Seen) {
    let list = seen.list
    guard list.window != nil, !list.isTracking, !list.isDecelerating else { return }
    for row in seen.rows {
      guard let frame = frame(of: row.id, in: list) else { continue }
      let moved = frame.minY - row.y
      guard abs(moved) > 0.5 else { return }
      let lowest = -list.adjustedContentInset.top
      let highest = max(lowest, list.contentSize.height + list.adjustedContentInset.bottom - list.bounds.height)
      let y = min(max(list.contentOffset.y + moved, lowest), highest)
      list.setContentOffset(CGPoint(x: list.contentOffset.x, y: y), animated: false)
      return
    }
  }

  /// The row's frame from the top of the list's own frame, or nil when no cell
  /// on screen shows it.
  private func frame(of rowId: String, in list: UICollectionView) -> CGRect? {
    guard let view = rows.object(forKey: rowId as NSString), view.rowId == rowId,
          view.window != nil, Self.list(holding: view) === list
    else { return nil }
    let frame = view.convert(view.bounds, to: list)
    return frame.offsetBy(dx: -list.contentOffset.x, dy: -list.contentOffset.y)
  }

  private static func list(holding view: UIView) -> UICollectionView? {
    var next: UIView? = view
    while let current = next {
      if let list = current as? UICollectionView { return list }
      // A cell kept for reuse stays in the list, hidden.
      if current.isHidden { return nil }
      next = current.superview
    }
    return nil
  }
}

/// The fold swaps the phone's list for the sessions column, and back: each one
/// opens where the other was left.
struct WorkListOpensWhereLeft: ViewModifier {
  let keeper: WorkListPlaceKeeper
  let proxy: ScrollViewProxy
  let hasRows: Bool
  /// This list's own: a list shown again after a page over it kept its place.
  @State private var width: CGFloat = 0

  func body(content: Content) -> some View {
    content.onGeometryChange(for: CGFloat.self, of: { $0.size.width }) { next in
      guard next > 0, abs(next - width) > 0.5 else { return }
      width = next
      keeper.reopen(proxy)
    }
    .onChange(of: hasRows, initial: true) { _, hasRows in
      if hasRows, width > 0 { keeper.rowsArrived(proxy) }
    }
  }
}

private final class WorkListRowPlaceView: UIView {
  /// A cell used again shows another row.
  var rowId = ""
}

/// Tells `WorkListPlaceKeeper` where a row is. Draws nothing.
struct WorkListRowPlace: UIViewRepresentable {
  let rowId: String
  let keeper: WorkListPlaceKeeper

  func makeUIView(context: Context) -> UIView {
    let view = WorkListRowPlaceView()
    view.isUserInteractionEnabled = false
    return view
  }

  func updateUIView(_ view: UIView, context: Context) {
    guard let view = view as? WorkListRowPlaceView else { return }
    keeper.note(view, for: rowId)
  }
}
