import Combine
import SwiftUI
import UIKit
import AVKit


let workDateFormatter = ISO8601DateFormatter()
private let workRootBottomTabBarScrollMargin: CGFloat = 24

/// The chats to prefetch: the first `topCount` chat rows in display order,
/// plus every chat whose turn is running.
func workChatPrefetchSessionIds(
  _ sessions: [TerminalSessionSummary],
  topCount: Int = 6
) -> [String] {
  var ids: [String] = []
  var seen = Set<String>()
  for session in sessions where isChatSession(session) {
    let live = normalizedWorkChatSessionStatus(session: session, summary: nil) == "active"
    guard ids.count < topCount || live else { continue }
    if seen.insert(session.id).inserted { ids.append(session.id) }
  }
  return ids
}

/// Each owner answers for one project on one connection. An identical
/// revision on a replacement connection is a new opportunity to read.
private struct WorkParentRead: Equatable {
  struct Source: Equatable {
    let machine: String
    let project: String
    let scope: MissingParentReadScope
    let incarnation: UInt64?
    let revision: UInt64
  }

  let source: Source
  let ids: Set<String>

  /// Another owner's response may restart the list task. Keep the retry
  /// budget of each remaining ID until its own connection changes.
  @MainActor
  final class Progress {
    let source: Source
    var attempts: [String: Int] = [:]

    init(source: Source) { self.source = source }
  }

  @MainActor
  func load(from sync: SyncService, progress: Progress) async {
    let delays: [Duration] = [.zero, .milliseconds(500), .seconds(2)]
    let sorted = ids.sorted()
    for (attempt, delay) in delays.enumerated() {
      let pending = sorted.filter { progress.attempts[$0, default: 0] == attempt }
      guard !pending.isEmpty else { continue }
      if delay > .zero {
        do { try await Task.sleep(for: delay) } catch { return }
      }
      for start in stride(from: 0, to: pending.count, by: 100) {
        guard !Task.isCancelled, source.scope.isCurrent(in: sync) else { return }
        let batch = Array(pending.dropFirst(start).prefix(100))
        let outcome: RosterChatsLoadOutcome
        if let incarnation = source.incarnation {
          guard let link = sync.machineFleet?.connection(for: source.machine),
                link.incarnation == incarnation, link.linkRevision == source.revision else { return }
          outcome = await link.loadRosterChats(projectId: source.project, ids: batch, scope: source.scope)
        } else {
          guard sync.connectionGeneration == source.revision else { return }
          outcome = await sync.loadRosterChats(projectId: source.project, ids: batch, scope: source.scope)
        }
        guard !Task.isCancelled else { return }
        for id in batch {
          progress.attempts[id] = outcome == .retryable ? attempt + 1 : delays.count
        }
      }
    }
  }
}

/// Keeps the Work view state attached to the active project+host scope and
/// writes it back as it changes.
///
/// Packaged as one `ViewModifier` rather than four inline `.onChange`s plus a
/// `.task`: `WorkRootListScreen.body` is a long enough chain that adding five
/// more modifiers to it exceeds the Swift type-checker's budget and fails the
/// build.
/// Bookkeeping the list keeps across renders that must never invalidate it
/// (a reference, so writes are not state changes).
@MainActor
final class WorkRootBookkeeping {
  /// IDs answered (including deleted parents) or exhausted on this connection.
  /// Keep only IDs still missing so a change on another machine cannot replay them.
  fileprivate var parentReadProgress: [String: WorkParentRead.Progress] = [:]

  /// Last set handed to `warmChatThreads`, so the prefetch fires only when the
  /// set of chats worth warming changes.
  var lastPrefetchSessionIds: [String] = []
  /// Per-lane fingerprint of the session rows at the last chat-summary
  /// refresh, and when every lane was last refreshed. A CRDT tick refreshes
  /// only the lanes whose rows changed; a full sweep still runs every
  /// `workChatSummaryFullSweepInterval`.
  var summaryLaneSignatures: [String: Int] = [:]
  /// Lanes the computer has answered for since the project opened. The other
  /// ones show what an earlier launch saved.
  var readSummaryLaneIds: Set<String> = []
  var lastFullChatSummarySweep = Date.distantPast
  /// Which lanes came back out of the Working shelf, handed from one
  /// presentation build to the next so returned lanes keep floating.
  var laneReturnState = WorkLaneReturnState.empty
  /// Which Workstream Groups came back out of the Working shelf, so returned
  /// groups float to the top of unpinned active groups.
  var workGroupReturnState = WorkLaneReturnState.empty
  /// First-seen `startedAt` latched per roster-projected session id when an
  /// older host omits `RemoteRosterChat.startedAt`.
  var rosterStartedAtBySessionId: [String: String] = [:]
  /// Active bounded drain loop for `listChatSessions` refreshes; cancelled and
  /// reset only when switching projects so overlapping ticks for the same
  /// project never discard in-flight lane results.
  var chatSummaryRefreshTask: Task<Void, Never>?
  var chatSummaryRefreshProjectId: String?
  var chatSummaryRefreshGeneration = 0
  /// Lanes currently executing `listChatSessions` (at most 4 concurrent).
  var inFlightSummaryLaneIds: Set<String> = []
  /// Ordered deduplicated queue of lanes awaiting the next bounded sweep batch.
  var queuedSummaryLaneIds: [String] = []
  var queuedSummaryLaneIdSet: Set<String> = []
  /// The inputs of the newest body pass. A rebuild takes them when it runs,
  /// which can be after the pass that asked for it.
  var inputs: WorkRootSyncInputs?
  /// The project, and the filters, grouping and pins, of the last rebuild.
  var builtScope: String?
  var builtChoices: WorkListChoices?
  /// Something changed while a rebuild ran: it runs once more after it.
  var rebuildsAgain = false
  /// The list is drawn again after a page or another tab covered it.
  var listReturned = false
  /// When its rows last read the clock.
  var drawnAt = Date()
  /// The computer whose roster this list last showed live. A dial after a
  /// return to the app keeps it; really offline clears it.
  var rosterLiveMachineKey: String?
  /// A finger is on the list, or it still glides.
  var listIsMoving = false
  /// The newest build, whose order waits for the list to rest.
  var heldPresentation: WorkRootSessionPresentation?
  let places: WorkListPlaceKeeper
  let rowCapabilities = WorkRowCapabilityTable()
  /// What the Linear, Cursor and cloud menu entries were last asked for.
  var askedIntegrations: (key: String, at: Date)?

  init(listRow: SavedListRow?) {
    places = WorkListPlaceKeeper(leftOn: listRow)
  }
}

/// Mirrors `terminalBufferRevision` into the list only while a search is
/// typed. Terminal output streams constantly and the list only cares about it
/// when output is being searched; outside that the handler returns without a
/// state write, so streaming output never wakes the list.
private struct WorkSearchOutputRevisionModifier: ViewModifier {
  @Environment(\.tabIsActive) private var tabIsActive
  let publisher: AnyPublisher<Int, Never>
  let isSearching: Bool
  let cover: WorkListCover
  @Binding var revision: Int

  func body(content: Content) -> some View {
    content.onReceive(publisher) { next in
      guard tabIsActive, isSearching, cover.listIsOpen, revision != next else { return }
      revision = next
    }
  }
}

/// What covers the list, for the modifiers around it. Each reads it in its own
/// body: a list that reads `path` is built again, with every row, as a chat
/// opens and on the way back. A closure the list passes to one must not read
/// `path` or `openRoute` while it draws: its copy can be from before the push.
private struct WorkListCover: DynamicProperty {
  @Binding var path: NavigationPath
  @Binding var cloudLaunchPageOpen: Bool
  @Binding var firstReadPending: Bool

  /// Nothing is pushed over the list, only a launch page that waits for its
  /// chat's row, or a chat over a list not built yet.
  var listIsOpen: Bool { path.isEmpty || cloudLaunchPageOpen || firstReadPending }

  /// Of no interest. Not an `Optional`: SwiftUI follows no state inside one.
  static var ignored: WorkListCover {
    WorkListCover(path: .constant(NavigationPath()), cloudLaunchPageOpen: .constant(false), firstReadPending: .constant(false))
  }
}

/// `.task(id:)` for the tab on screen. The modifier reads the tab, so leaving
/// Work and coming back redraws none of its rows. A hidden tab counts as a nil
/// key, and `action` runs for nil too, to put away what it started. With a
/// `cover` so does a covered list.
private struct WorkTabTask<Key: Equatable>: ViewModifier {
  @Environment(\.tabIsActive) private var tabIsActive
  let key: Key?
  let cover: WorkListCover
  let action: @MainActor (Key?) async -> Void

  func body(content: Content) -> some View {
    let shownKey = tabIsActive && cover.listIsOpen ? key : nil
    content.task(id: shownKey) { await action(shownKey) }
  }
}

/// A pushed chat keeps the list's own tasks from running, so the first build
/// under it runs from the screen.
private struct WorkCoveredTask<Key: Equatable>: ViewModifier {
  let key: Key
  let cover: WorkListCover
  let action: @MainActor (Key?) async -> Void

  func body(content: Content) -> some View {
    let isCovered = cover.firstReadPending && !cover.path.isEmpty && !cover.cloudLaunchPageOpen
    content.workTabTask(id: isCovered ? key : nil, action)
  }
}

/// `WorkTabTask` for a revision of the app's data, read here: among the list's
/// inputs, each new one drew every row again before its read had started.
private struct SyncedWorkTabTask<Key: Equatable>: ViewModifier {
  let key: @MainActor () -> Key?
  let cover: WorkListCover
  let action: @MainActor (Key?) async -> Void
  @ObservedObject private var syncPublishes = SyncMenuSafePublisher.shared

  func body(content: Content) -> some View {
    content.workTabTask(id: key(), cover: cover, action)
  }
}

/// `.onChange(of:)` with the same rule.
private struct WorkTabChange<Value: Equatable>: ViewModifier {
  @Environment(\.tabIsActive) private var tabIsActive
  let value: Value?
  let cover: WorkListCover
  let action: (Value?) -> Void

  func body(content: Content) -> some View {
    content.onChange(of: tabIsActive && cover.listIsOpen ? value : nil) { _, shown in action(shown) }
  }
}

private struct WorkListOpenChange: ViewModifier {
  let cover: WorkListCover
  let action: (Bool) -> Void

  func body(content: Content) -> some View {
    content.onChange(of: cover.listIsOpen) { _, isOpen in action(isOpen) }
  }
}

private struct WorkPageCountChange: ViewModifier {
  @Binding var path: NavigationPath
  let action: (Int) -> Void

  func body(content: Content) -> some View {
    content.onChange(of: path.count) { _, count in action(count) }
  }
}

/// The root tab bar goes while a page is pushed.
private struct WorkHidesTabBar: ViewModifier {
  @Binding var path: NavigationPath
  /// The display's edge rail is the tab bar, and stays.
  let hasEdgeRail: Bool

  func body(content: Content) -> some View {
    content.adeRootTabBarHidden(!path.isEmpty && !hasEdgeRail)
  }
}

private struct WorkIsUnderHubKey: EnvironmentKey {
  static let defaultValue = false
}

private extension EnvironmentValues {
  /// The Hub is up: what is open here is not where a launch would go. Not one
  /// of the list's inputs, so going to the Hub and back redraws no row.
  var workIsUnderHub: Bool {
    get { self[WorkIsUnderHubKey.self] }
    set { self[WorkIsUnderHubKey.self] = newValue }
  }
}

private struct WorkOpenRouteTracking: ViewModifier {
  @Environment(\.workIsUnderHub) private var isUnderHub
  @Binding var route: WorkHeapBoxed<WorkSessionRoute>?
  let scope: String?
  let changed: (WorkOpenRouteKey, WorkOpenRouteKey) -> Void

  func body(content: Content) -> some View {
    content.onChange(of: WorkOpenRouteKey(route: route?.wrappedValue, hubPresented: isUnderHub, scope: scope)) { old, new in
      changed(old, new)
    }
  }
}

private extension View {
  func workTabTask<Key: Equatable>(
    id key: Key?,
    cover: WorkListCover = .ignored,
    _ action: @escaping @MainActor (Key?) async -> Void
  ) -> some View {
    modifier(WorkTabTask(key: key, cover: cover, action: action))
  }

  func workTabTask<Key: Equatable>(
    synced key: @escaping @MainActor () -> Key?,
    cover: WorkListCover = .ignored,
    _ action: @escaping @MainActor (Key?) async -> Void
  ) -> some View {
    modifier(SyncedWorkTabTask(key: key, cover: cover, action: action))
  }

  func onWorkTabChange<Value: Equatable>(
    of value: Value?,
    cover: WorkListCover = .ignored,
    _ action: @escaping (Value?) -> Void
  ) -> some View {
    modifier(WorkTabChange(value: value, cover: cover, action: action))
  }
}

private struct WorkViewStateScopeModifier: ViewModifier {
  let filterPanelOpen: Bool
  let signature: WorkProjectViewState
  /// The workspace owner, once it has told which folders it has.
  let checkoutsKnownOn: String?
  let autoExpandFilterKey: String
  let applyScope: () -> Void
  let onCheckoutsKnown: () -> Void
  let onFiltersOpened: () -> Void
  let onAutoExpandFilterKeyChanged: (String) -> Void
  let persist: () -> Void

  func body(content: Content) -> some View {
    content
      // Opening the filters is the user taking the view back from a deeplink;
      // from here on their choices are theirs and get persisted again.
      .onChange(of: filterPanelOpen) { _, isOpen in
        if isOpen { onFiltersOpened() }
      }
      .onChange(of: autoExpandFilterKey) { _, next in
        onAutoExpandFilterKeyChanged(next)
      }
      .onChange(of: signature) { _, _ in persist() }
      .task {
        applyScope()
        if checkoutsKnownOn != nil { onCheckoutsKnown() }
      }
      .onChange(of: checkoutsKnownOn) { _, machineKey in
        if machineKey != nil { onCheckoutsKnown() }
      }
  }
}

/// One line of `ade.work.archivedSessionIds`: a chat that this phone archived,
/// and the copy of the project it is in. A line of an older version is the id
/// alone; it does not say which copy, so it counts for each.
struct WorkArchiveMark: Hashable {
  static let storageKey = "ade.work.archivedSessionIds"

  let sessionId: String
  private var machineKey: String?
  private var projectId: String?
  private var rootPath: String?

  init(sessionId: String, place: SyncPlace) {
    self.sessionId = sessionId
    // The row of a saved copy already has its computer in its id.
    guard let machineKey = place.machineKey, cloudSessionCopyRef(rowId: sessionId) == nil else { return }
    self.machineKey = machineKey
    projectId = place.projectId
    rootPath = place.rootPath
  }

  init(line: Substring) {
    let parts = line.split(separator: "\u{1}", omittingEmptySubsequences: false).map(String.init)
    guard parts.count == 4 else {
      sessionId = String(line)
      return
    }
    sessionId = parts[3]
    machineKey = parts[0]
    projectId = parts[1].isEmpty ? nil : parts[1]
    rootPath = parts[2].isEmpty ? nil : parts[2]
  }

  static func marks(in storage: String) -> Set<WorkArchiveMark> {
    Set(storage.split(separator: "\n").map(WorkArchiveMark.init(line:)))
  }

  static func storage(_ marks: Set<WorkArchiveMark>) -> String {
    marks.map(\.line).sorted().joined(separator: "\n")
  }

  /// A screen other than Work brought these chats back on their computer.
  @MainActor
  static func remove(_ ids: [String], at place: SyncPlace) {
    let saved = SavedSetting(wrappedValue: "", storageKey)
    let all = marks(in: saved.wrappedValue)
    let kept = all.filter { mark in !ids.contains { mark.isFor($0, at: place) } }
    if kept.count < all.count { saved.wrappedValue = storage(kept) }
  }

  private var line: String {
    guard let machineKey else { return sessionId }
    return [machineKey, projectId ?? "", rootPath ?? "", sessionId].joined(separator: "\u{1}")
  }

  /// Whether this is the chat's mark at `place`; nil, or a place without a
  /// computer, is one that the phone does not know.
  func isFor(_ id: String, at place: SyncPlace?) -> Bool {
    guard id == sessionId else { return false }
    guard let machineKey, let place, place.machineKey != nil else { return true }
    let marked = SyncPlace(machineKey: machineKey, projectId: projectId, rootPath: rootPath)
    // A DAEX Cloud computer has one copy, so its mark names no project.
    return marked.isSame(as: place) || (place.machineKey == machineKey && projectId == nil && rootPath == nil)
  }
}

/// `openPlace` is where the rows with a plain lane id are.
func resolvedWorkArchivedSessionIds(
  localStorage: String,
  chatSummaries: [String: AgentChatSessionSummary],
  sessions: [TerminalSessionSummary] = [],
  openPlace: SyncPlace?
) -> Set<String> {
  let marks = Dictionary(grouping: WorkArchiveMark.marks(in: localStorage), by: \.sessionId)
  let local = Set(marks.isEmpty ? [] : sessions.compactMap { session -> String? in
    guard let marks = marks[session.id] else { return nil }
    let copy = workSessionCopy(session, workspaceMachineKey: openPlace?.machineKey)
    let place = copy.isOpenProject
      ? openPlace
      : SyncPlace(machineKey: copy.machineKey, projectId: copy.projectId, rootPath: nil)
    return marks.contains { $0.isFor(session.id, at: place) } ? session.id : nil
  })
  var archivedChats = Set(chatSummaries.values.compactMap { summary in
    summary.archivedAt == nil ? nil : summary.sessionId
  })
  // A summary has no copy, and the open project's can have the id of another
  // copy's row; that row says itself whether it is archived.
  if !archivedChats.isEmpty {
    for session in sessions where isWorkRemoteLaneId(session.laneId) { archivedChats.remove(session.id) }
  }
  let archivedSessions = Set(sessions.compactMap { session in
    session.archivedAt == nil ? nil : session.id
  })
  return local.union(archivedChats).union(archivedSessions)
}

func workPendingChatCreationMatchesProject(
  _ creation: PendingChatCreation,
  projectId: String?,
  projectRootPath: String?
) -> Bool {
  let creationId = creation.projectId?.trimmingCharacters(in: .whitespacesAndNewlines)
  let activeId = projectId?.trimmingCharacters(in: .whitespacesAndNewlines)
  let plainCreationId = syncFleetParseMarkedProjectId(creationId)?.projectId ?? creationId
  let plainActiveId = syncFleetParseMarkedProjectId(activeId)?.projectId ?? activeId
  if let creationId, !creationId.isEmpty, let activeId, !activeId.isEmpty {
    if creationId == activeId || plainCreationId == plainActiveId {
      return true
    }
  }
  let creationRoot = syncNormalizedProjectRootScope(creation.projectRootPath)
  let activeRoot = syncNormalizedProjectRootScope(projectRootPath)
  if let creationRoot, let activeRoot, creationRoot == activeRoot { return true }
  // Legacy pending rows predate project scoping; keep them visible in the
  // active project rather than orphaning an offline draft after upgrade.
  return (creationId == nil || creationId?.isEmpty == true) && creationRoot == nil
}

struct WorkSessionRoute: Hashable {
  let openId: UUID = UUID()
  let sessionId: String
  /// Set for a row from another machine: the chat opens through that
  /// machine's roster connection.
  var remoteChat: WorkChatCrossProjectContext? = nil
  /// Set for another machine's CLI or shell session that streams over that
  /// machine's light link, without a workspace change.
  var remoteTerminal: WorkRemoteTerminalContext? = nil
  var openingPrompt: String? = nil
  var openingPromptDispatchHandled = false
  var openingDeliveryState: String? = nil
  var openingAttachments: [AgentChatFileRef] = []
}

/// What re-runs the presentation rebuild. Scalars only: the list's own rows
/// are represented by `projectionDataRevision`, which bumps whenever any of the
/// five row sources changes, so no body evaluation compares whole arrays.
struct WorkRootSessionPresentationTaskKey: Equatable {
  let projectionDataRevision: Int
  let selectedLaneId: String
  let selectedStatus: WorkSessionStatusFilter
  let searchText: String
  let searchOutputRevision: Int?
  let archivedSessionIdsStorage: String
  let sessionOrganizationRaw: String
  let machineFilterStorage: String
  /// Everything the rebuild reads off `SyncService` that can change it: the
  /// active roster revision, launches, pending creations, GitHub PRs, lane
  /// deletions. Already narrowed and compared once by `WorkRootScreen`.
  let sync: WorkRootSyncInputs
  let loadedProjectionProjectId: String?
  /// Bumped when the soonest snooze, wake-grace, or 5-minute turn-stall
  /// deadline lapses so the cached groups re-derive.
  let snoozeEpoch: Int
  let pinnedLaneIds: LanePins
  let foldBusyLanes: Bool
}

/// A launch page asked from outside Work, with the scope it waits for.
struct WorkCloudLaunchPageRequestScope: Equatable {
  let request: CloudLaunchPageRequest?
  let accountScopeId: String?
  let projectId: String?
}

/// The project the Work tab shows: a computer's copy, or the account
/// project while no computer shows it.
struct WorkProjectScope: Equatable {
  let projectId: String?
  let rootPath: String?
  let hostIdentity: String?
  let accountScopeId: String?
  /// `SyncService.openProjectScope`: two projects with no computer's copy
  /// differ only here.
  let openScope: String?

  init(_ inputs: WorkRootSyncInputs) {
    projectId = inputs.activeProjectId
    rootPath = inputs.activeProjectRootPath
    hostIdentity = inputs.activeProjectHostIdentity
    accountScopeId = inputs.accountScopeProjectId
    openScope = inputs.openScope
  }

  /// Another project, or another copy of it. A computer's identity alone
  /// moves only the filters.
  func showsAnotherProject(than previous: WorkProjectScope) -> Bool {
    projectId != previous.projectId || (projectId == nil && openScope != previous.openScope)
  }

  /// The id changed but the open chat's home did not, so it stays open:
  /// the same checkout on the same computer re-keyed to that computer's own
  /// project id, or the account-only scope (no computer showed the project)
  /// handing over to the copy of a computer that just woke. Any other change,
  /// another computer's copy included, closes it.
  /// `copyAccountProjectId`: the account project of the copy now open.
  func keepsOpenPage(from previous: WorkProjectScope, copyAccountProjectId: () -> String?) -> Bool {
    if previous.projectId != nil {
      guard let rootPath, let hostIdentity else { return false }
      return rootPath == previous.rootPath && hostIdentity == previous.hostIdentity
    }
    guard projectId != nil, let scopeId = previous.accountScopeId else { return false }
    return copyAccountProjectId() == scopeId
  }
}

/// The slice of `SyncService` the Work list renders from, read once per
/// publish by `WorkRootScreen` and compared before anything else runs.
///
/// `SyncService` publishes ~15 times a second while a chat streams. The list
/// used to observe it whole, so its body — and the ~35-argument row builders
/// under it — re-ran on every one of those, including while it sat hidden
/// behind an open chat. Now the list re-renders only when a value in here
/// changes; which tab is on screen is not one of them. While the list is not
/// on screen (another tab, or a chat pushed on top) only the fields a pushed
/// destination or a deeplink needs are read; everything that exists purely to
/// draw rows keeps the value it was last drawn with, so row-only churn cannot
/// wake a hidden list at all, and a swipe back shows the list as it was left.
struct WorkRootSyncInputs: Equatable {
  // Always tracked.
  /// `SyncService.openProjectScope`.
  var openScope: String?
  var isLive = false
  /// The socket, now (`WorkRootListScreen.isLive`): `isLive` stays on while a
  /// return or a launch still dials.
  var linkIsUp = false
  /// The paired machines with a live link. An open chat on another machine
  /// gates its composer on its own machine, also while the list is hidden.
  var liveMachineKeys: Set<String> = []
  var isAttached = false
  var hostUnreachable = false
  /// The socket is mid-connect: the header says so, the list doesn't.
  var hostConnecting = false
  var activeProjectId: String?
  var activeProjectRootPath: String?
  var activeProjectHostIdentity: String?
  /// The account project the tabs show while no computer's copy is open
  /// (`WorkProjectScope.keepsOpenPage`).
  var accountScopeProjectId: String?
  var workSessionNavigationRequestId: String?
  var workLaneNavigationRequestId: String?
  // Tracked only while the list is visible, and kept as last drawn after that.
  /// With no computer's copy open, the chats come from the account: whether one
  /// read of it ended, answered or not.
  var accountReadEnded = false
  var suppressHydrationNotices = false
  var workStatus = SyncDomainStatus.disconnected
  var rosterRevision = 0
  /// The workspace owner's roster arrived on this connection. Its first
  /// answer after a reconnect can be an empty delta that moves no revision,
  /// yet it is what lets Work leave out rows whose lane no computer has.
  var rosterLiveOnConnection = false
  /// `workspaceMachineKey`, once `SyncService.workspaceCheckoutsAreKnown`.
  var checkoutsKnownOn: String?
  var chatLaunchRevision = 0
  /// Side chats opened or ended live: the rows' marks and hiding follow.
  var sideChatRevision = 0
  /// A chat found to be a scout's leaves the list, also after it was built.
  var knownIdentitySessionIds: Set<String> = []
  var pendingChatCreations: [PendingChatCreation] = []
  var laneGithubPrItems: [GitHubPrListItem] = []
  var pendingLaneDeletionIds: Set<String> = []
  var projectIconDataUrl: String?
  var showsLinear = false
  var showsCursorCloud = false
  var showsGitHubIssues = false
  var showsCloud = false
  var laneColorAvailable = false
  var laneManageAvailable = false
  var lifecycleAvailable = false
  var snoozeAvailable = false
  var spawnKindUpdateAvailable = false
  var deleteSessionAvailable = false
  var generateNamesAvailable = false
  /// Session-menu parity with desktop: Set tag, Restart agent, Hand off ▸.
  /// The workspace owner's answer only — it re-renders the list when its
  /// capabilities change. Each row asks the brain that owns its chat
  /// (`sessionListRow`), since a chat on another machine or project may differ.
  var chatTagAvailable = false
  var restartAgentAvailable = false
  var localHandoffAvailable = false
  var crossMachineHandoffAvailable = false
  var autoHandoffAvailable = false
  /// Other machines' checkouts of the open repository (their chats join
  /// the list). Tracked only while the list is visible.
  var remoteMachineRepos: [WorkRemoteMachineRepo] = []
  /// The project `remoteMachineRepos` was matched for: a rebuild that runs
  /// after a project switch drops rows matched for the old one.
  var remoteMachineReposProjectId: String?
  /// The Machine filter's choices: the workspace owner, then the machines in
  /// `remoteMachineRepos`. Tracked only while the list is visible.
  var machineFilterOptions: [WorkMachineFilterOption] = []
  /// False while the workspace owner is off: its rows are not listed.
  var workspaceListsWork = true
  /// What is over the rows while the workspace owner is away.
  var workspaceRowState = MachineRowState.connected
  var workspaceUpdatingLine: String?
  var workspaceMachineName = ""
  /// Why the workspace owner does not connect again by itself.
  var workspaceTrouble: WorkWorkspaceTrouble?
  /// The other machines in `remoteMachineRepos` whose rows are not plain, by
  /// machine key.
  var awayMachines: [String: WorkAwayMachine] = [:]
  var cloudRowFacts = WorkCloudRowFacts()
  /// True when viewing an account-only project scope with no local primary copy.
  var isAccountProjectScope = false
  /// The last failed wake of an ADE Cloud computer, when none is waking.
  var cloudWakeFailureKey: String?
  var cloudWakeFailureMessage: String?
  var workOlderSessionsMode: WorkOlderSessionsMode = .none
  var workHasMoreOlderSessions = false
  var workLoadingMoreSessions = false
  /// The `remoteMachineRepos` (by `id`) whose live connection still has
  /// unloaded older roster chats.
  var remoteOlderChatRepoIds: Set<String> = []
  /// The `remoteMachineRepos` (by `id`) currently paging older chats.
  var remoteLoadingOlderChatRepoIds: Set<String> = []

  init() {}

  /// `held`: what a list that is not on screen was last drawn with.
  @MainActor
  init(_ sync: SyncService, fleet: MachineFleet? = nil, listVisible: Bool, held: WorkRootSyncInputs? = nil) {
    if !listVisible, let held { self = held }
    isAttached = sync.presentedLink.showsLive
    isLive = isAttached && sync.projectHostIsLive
    linkIsUp = sync.connectionState == .connected && sync.projectHostIsLive
    #if DEBUG
    if WorkRootPreviewFixture.active?.forcesLive == true { isLive = true }
    #endif
    openScope = sync.openProjectScope
    hostUnreachable = sync.presentedConnectionState.isHostUnreachable
    liveMachineKeys = Set(fleet?.liveMachineKeys ?? [])
    activeProjectId = sync.activeProjectId
    activeProjectRootPath = sync.activeProjectRootPath
    activeProjectHostIdentity = sync.activeProjectHostIdentity
    accountScopeProjectId = sync.activeAccountProjectId
    workSessionNavigationRequestId = sync.requestedWorkSessionNavigation?.id
    workLaneNavigationRequestId = sync.requestedWorkLaneNavigation?.id
    guard listVisible else { return }
    hostConnecting = sync.presentedConnectionState == .connecting
    accountReadEnded = sync.cloudServerReadFinished || sync.cloudServerLastReadFailed
    suppressHydrationNotices = sync.shouldSuppressDomainHydrationNotices
    workStatus = sync.status(for: .work)
    let activeProject = sync.activeProject
    rosterRevision = sync.rosterRevision(for: activeProject)
    rosterLiveOnConnection = sync.rosterLiveOnConnection
    checkoutsKnownOn = sync.workspaceCheckoutsAreKnown ? sync.workspaceMachineKey : nil
    chatLaunchRevision = sync.chatLaunchRevision
    sideChatRevision = sync.sideChatRevision
    knownIdentitySessionIds = sync.knownIdentitySessionIds
    pendingChatCreations = sync.pendingChatCreations
    laneGithubPrItems = sync.laneGithubPrItems
    pendingLaneDeletionIds = sync.pendingLaneDeletionIds
    let store = AccountProjectStore.shared
    let linkedId = accountScopeProjectId ?? activeProject?.accountProjectId
    let linked = linkedId.flatMap { store.listState.rows[$0] }
    if let account = linked ?? sync.accountProjectForActiveProject(), account.isLive {
      projectIconDataUrl = account.shownIcon(activeProject?.iconDataUrl)
    } else {
      projectIconDataUrl = activeProject?.iconDataUrl
    }
    showsLinear = sync.activeProjectId != nil || sync.linearReadsThroughAccount
    showsCursorCloud = sync.activeProjectId != nil
      && sync.cursorCloudConnected
      && sync.supportsRemoteAction("ai.cursorCloudFleet")
    showsGitHubIssues = sync.activeProjectId.map { sync.githubIssuesMenuProjectIds.contains($0) } ?? false
    // Settings' rule: with no live brain (its computer asleep) the pane reads the account.
    showsCloud = sync.cloudSettingsOffered
    laneColorAvailable = sync.canInvokeRemoteAction("lanes.updateAppearance")
    laneManageAvailable = sync.canInvokeRemoteAction("lanes.rename")
    lifecycleAvailable = sync.supportsSessionLifecycleActions
    snoozeAvailable = sync.supportsSessionSnoozeActions
    spawnKindUpdateAvailable = sync.supportsSpawnKindUpdate
    deleteSessionAvailable = sync.supportsWorkSessionDeletion
    generateNamesAvailable = sync.canInvokeRemoteAction("chat.regenerateSessionMetadata")
    chatTagAvailable = sync.canInvokeRemoteAction("chat.updateSession")
    restartAgentAvailable = sync.canInvokeRemoteAction("chat.restartSession")
    localHandoffAvailable = sync.canInvokeRemoteAction("chat.handoff")
    crossMachineHandoffAvailable = sync.canInvokeRemoteAction("chat.getCrossMachineHandoffOptions")
      && sync.canInvokeRemoteAction("chat.startCrossMachineHandoff")
    autoHandoffAvailable = sync.autoHandoffRulesAvailable && sync.canInvokeRemoteAction("automations.saveDraft")
    workspaceListsWork = sync.workspaceRowState != .off
    // With no computer paired there is none to wait for.
    workspaceRowState = sync.workspaceMachineKey == nil ? .connected : sync.workspaceRowState
    workspaceUpdatingLine = sync.workspaceUpdatingLine
    workspaceMachineName = sync.workspaceMachineDisplayName
    if !workspaceListsWork {
      if let requirement = sync.relayAuthorizationRequirement {
        workspaceTrouble = WorkWorkspaceTrouble(message: requirement.errorDescription, needsPairing: false)
      } else if sync.lastPairingFailure != nil {
        workspaceTrouble = WorkWorkspaceTrouble(message: sync.lastError, needsPairing: true)
      }
    }
    isAccountProjectScope = sync.isAccountProjectScope
    #if DEBUG
    // The fixture owns the local rows even without a paired computer.
    if WorkRootPreviewFixture.active != nil {
      workspaceListsWork = true
      workspaceRowState = .connected
    }
    #endif
    cloudWakeFailureKey = sync.anyCloudWakeFailure?.fleetKey
    cloudWakeFailureMessage = sync.anyCloudWakeFailure?.message
    workOlderSessionsMode = sync.workOlderSessionsMode
    workHasMoreOlderSessions = sync.workHasMoreOlderSessions
    workLoadingMoreSessions = sync.workLoadingMoreSessions
    // Every paired machine with a copy whose rows show: live, reconnecting,
    // or an ADE Cloud computer. An offline, parked or disconnected computer's
    // rows are not listed.
    // The workspace owner's other folders of the repository are listed first,
    // for as long as its own rows show.
    remoteMachineReposProjectId = activeProject?.id
    let workspaceOthers = workspaceListsWork ? sync.workspaceMachineOtherCheckouts() : []
    remoteMachineRepos = workspaceOthers
    let shownMachines = fleet?.shownMachines ?? []
    if let fleet, !shownMachines.isEmpty {
      remoteMachineRepos += sync.remoteReposForActiveProject(machines: shownMachines)
      for repo in remoteMachineRepos where repo.machineKey != sync.workspaceMachineKey {
        awayMachines[repo.machineKey] = fleet.machine(for: repo.machineKey).flatMap { WorkAwayMachine($0) }
      }
    }
    // Do NOT eagerly download `all: true` older Done chats of every checkout on
    // Work open — `rosterChatPagesV1` already delivered all running, waiting,
    // failed, pinned, and 30 most recent chats per project. Older ones page in
    // one page at a time via user Load More (or a single bounded page on search).
    remoteOlderChatRepoIds = Set(remoteMachineRepos.filter(sync.hasMoreOlderChats(in:)).map(\.id))
    remoteLoadingOlderChatRepoIds = Set(remoteMachineRepos.filter(sync.isLoadingOlderChats(in:)).map(\.id))
    cloudRowFacts = workCloudRowFacts(repos: remoteMachineRepos, sync: sync, fleet: fleet)
    // The filter says "offline" from when the rows stop to open, not before.
    machineFilterOptions = workMachineFilterOptions(
      workspaceOwnerName: sync.workspaceMachineDisplayName,
      workspaceIsLive: isLive || workspaceRowState == .holding,
      remote: remoteMachineRepos,
      isLive: { fleet?.machine(for: $0)?.rowState.countsOnline ?? false },
      isCloud: { sync.isCloudFleetKey($0) },
      workspaceIsCloud: sync.isCloudFleetKey(sync.workspaceMachineKey),
      workspaceMachineKey: sync.workspaceMachineKey,
      includeWorkspaceOwner: !sync.isAccountProjectScope
    )
    #if DEBUG
    // The fixture has no machine to probe Cursor credentials on; show the entry
    // so the overflow menu can be screenshotted whole.
    if WorkRootPreviewFixture.active != nil { showsCursorCloud = true }
    // Nor any machine: name this one, and add a Mac Studio and three DAEX Cloud lane
    // computers through the real builder, so the filter panel's Machine row
    // shows, with DAEX Cloud folded into one choice.
    if WorkRootPreviewFixture.active != nil, machineFilterOptions.count == 1 {
      let previewRepo = { (key: String, name: String) in
        WorkRemoteMachineRepo(machineKey: key, machineName: name, projectId: "preview", rootPath: nil, lanes: [], chats: [])
      }
      machineFilterOptions = workMachineFilterOptions(
        workspaceOwnerName: "MacBook Pro",
        workspaceIsLive: isLive,
        remote: [
          previewRepo("preview-studio", "Mac Studio"),
          previewRepo("preview-cloud-1", "ade-cloud-lane-1"),
          previewRepo("preview-cloud-2", "ade-cloud-lane-2"),
          previewRepo("preview-cloud-3", "ade-cloud-lane-3"),
        ],
        isLive: { _ in true },
        isCloud: { $0.hasPrefix("preview-cloud-") }
      )
    }
    #endif
  }
}

struct WorkWorkspaceTrouble: Equatable {
  let message: String?
  /// Else it wants the person signed in, as its own account.
  let needsPairing: Bool
}

/// The Work tab. A thin shell whose only job is to turn `SyncService`'s
/// firehose into `WorkRootSyncInputs` and hand it to the real list, which is
/// a `SteadyView` on exactly those inputs. This body re-runs on every publish;
/// it reads a couple of dozen scalars and builds one struct, and the list
/// behind it does nothing unless the struct changed.
///
/// It also owns the navigation path, so "is the list on screen" (tab active and
/// nothing pushed) is known here, where the inputs are narrowed. The path starts
/// with the chat a launch reopens, so that chat is the first frame.
///
/// The list is not told which tab is on screen: that would redraw every row on
/// each switch. Its tasks read it from the environment (`WorkTabTask`).
struct WorkRootScreen: View {
  @ObservedObject private var accountProjects = AccountProjectStore.shared
  /// Deleted and soon deleted computers (`workCloudRowFacts`).
  @ObservedObject private var accountCloud = AccountCloudStore.shared
  @ObservedObject private var syncPublishes = SyncMenuSafePublisher.shared
  private var syncService: SyncService { syncPublishes.service }

  @EnvironmentObject private var machineFleet: MachineFleet
  @EnvironmentObject private var dictationController: DictationController
  @Environment(\.tabIsActive) private var tabIsActive
  @StateObject private var start = WorkListStart()
  @State private var steady = SteadyViewHolder<WorkRootListScreen>()
  @State private var path: NavigationPath
  /// A pushed ADE Cloud launch page waits for its chat's row, so the list
  /// keeps reading while it shows (any other pushed page pauses it).
  @State private var cloudLaunchPageOpen = false
  /// The open project's list has not been built yet. It is built once also
  /// under a chat, so Back shows rows and not a list that starts to load.
  @State private var firstReadPending = true
  /// `WorkListCover.listIsOpen`, followed and not read off the three above: a
  /// `@State` that its owner reads redraws everything it is passed to as a
  /// binding, so the list was built again on each push and each Back.
  @State private var listIsOpen = true

  init() {
    _path = State(initialValue: WorkLaunchChat.path())
  }

  var body: some View {
    let _ = (start.tabIsActive = tabIsActive)
    steady(WorkRootListScreen(
      syncService: syncService,
      dictationController: dictationController,
      inputs: start.inputs(
        syncService,
        fleet: machineFleet,
        listVisible: tabIsActive && listIsOpen
      ),
      start: start,
      path: $path,
      cloudLaunchPageOpen: $cloudLaunchPageOpen,
      firstReadPending: $firstReadPending
    ))
    .modifier(WorkListOpenChange(
      cover: WorkListCover(path: $path, cloudLaunchPageOpen: $cloudLaunchPageOpen, firstReadPending: $firstReadPending)
    ) { listIsOpen = $0 })
    .environment(\.workIsUnderHub, syncService.projectHubPresented)
  }
}

struct WorkRootListScreen: View, Equatable {
  @Environment(\.accessibilityReduceMotion) var reduceMotion
  /// ADE Cloud launches change rarely (a read with backoff while one runs).
  @ObservedObject var cloudLaunches = AccountCloudLaunchStore.shared
  /// Regular width (the Duo's inner display): the list and the chat sit side by
  /// side instead of the chat being pushed over the list. Read here rather than
  /// passed down so a fold or unfold needs no navigation-path rewrite.
  @Environment(\.duoLayout) var duoLayout
  /// The layout on screen: `duoLayout.isWide`, once what is open was handed to
  /// it. Nil until the first frame is up.
  @State private var laidOutWide: Bool?
  /// Chats whose alerts are muted, the one copy every row reads. Observed
  /// here once (`onReceive` below) instead of in each row, so a change to the
  /// push service's other published state (permission, relay status,
  /// diagnostics) never invalidates the list's rows; only a change to this
  /// set does.
  @State private var mutedSessionIds: Set<String> = PushNotificationService.shared.mutedSessionIdsSnapshot
  /// Deliberately NOT observed: every value the body draws from arrives in
  /// `inputs`. Imperative code (actions, reloads) reads it directly.
  let syncService: SyncService
  /// App-level dictation singleton. Re-injected into pushed composer
  /// destinations below since `navigationDestination` builds outside the view
  /// tree and does not inherit environment objects.
  let dictationController: DictationController
  private let drawnInputs: WorkHeapBoxed<WorkRootSyncInputs>
  /// The same as `drawnInputs` in a body. An action can run in an older copy of
  /// this view, and still gets what is true now.
  var inputs: WorkRootSyncInputs { (start.lastInputs ?? drawnInputs).wrappedValue }
  @State private var steadyRows = SteadyRowsHolder<String, WorkSteadySessionRow>()
  @State private var clockTick = 0
  /// Transient auto-expand overlay while search or filters are active (never
  /// persisted to `collapsedSectionIdsStorage`).
  @State private var transientAutoExpand = WorkTransientAutoExpandState()
  let start: WorkListStart
  @Binding var path: NavigationPath
  /// The phone's pushed page is an ADE Cloud launch page (`openCloudLaunch`).
  @Binding var cloudLaunchPageOpen: Bool
  /// `WorkRootScreen.firstReadPending`.
  @Binding var firstReadPending: Bool

  private var workIntegrationsTaskKey: String {
    "\(inputs.activeProjectId ?? ""):\(inputs.activeProjectHostIdentity ?? ""):\(inputs.isAttached)"
  }

  /// Ask only a connected owner with one known copy of this project. A
  /// missing link must never wake a computer or start an all-history read.
  private var parentReads: [WorkParentRead] {
    let missing = sessionPresentation.missingForeignParents
    guard !missing.isEmpty, inputs.openScope == syncService.openProjectScope,
          inputs.accountScopeProjectId == syncService.activeAccountProjectId,
          presented.scope == syncService.screenScope,
          inputs.remoteMachineReposProjectId == syncService.activeProjectId else { return [] }
    let scope = MissingParentReadScope(syncService)
    let workspaceKey = scope.workspaceMachineKey
    return missing.keys.sorted().compactMap { machine in
      var projects = inputs.remoteMachineRepos.filter { $0.machineKey == machine }.map(\.projectId)
      if machine == workspaceKey, inputs.workspaceListsWork, let active = syncService.activeProject,
         let project = syncService.rosterProject(for: active) {
        projects.append(project.projectId)
      }
      guard projects.count == 1, let project = projects.first, let ids = missing[machine] else { return nil }
      let source: WorkParentRead.Source
      if machine == workspaceKey {
        guard syncService.canSendLiveRequests(), syncService.hasMoreOlderRosterChats(projectId: project) else { return nil }
        source = .init(machine: machine, project: project, scope: scope,
                       incarnation: nil, revision: syncService.connectionGeneration)
      } else {
        guard let link = syncService.machineFleet?.connection(for: machine), link.isLive,
              link.hasMoreOlderRosterChats(projectId: project) else { return nil }
        source = .init(machine: machine, project: project, scope: scope,
                       incarnation: link.incarnation, revision: link.linkRevision)
      }
      return WorkParentRead(source: source, ids: ids)
    }
  }

  private func loadMissingParents(_ reads: [WorkParentRead]) async {
    guard !Task.isCancelled else { return }
    let sync = syncService
    let machines = Set(reads.map { $0.source.machine })
    bookkeeping.parentReadProgress = bookkeeping.parentReadProgress.filter { machines.contains($0.key) }
    await withTaskGroup(of: Void.self) { group in
      for read in reads {
        let source = read.source
        let progress: WorkParentRead.Progress
        if let prior = bookkeeping.parentReadProgress[source.machine], prior.source == source {
          progress = prior
          progress.attempts = progress.attempts.filter { read.ids.contains($0.key) }
        } else {
          progress = .init(source: source)
          bookkeeping.parentReadProgress[source.machine] = progress
        }
        group.addTask { await read.load(from: sync, progress: progress) }
      }
    }
  }

  private var workRemoteSearchPageTaskKey: String? {
    guard hasActiveFilters,
          let scopeKey = inputs.activeProjectId ?? inputs.accountScopeProjectId
    else { return nil }
    let reposKey = inputs.remoteMachineRepos
      .map { repo -> String in
        let shouldPrefetch = syncService.hasMoreOlderChats(in: repo) && !syncService.hasLoadedOlderChats(in: repo)
        return "\(repo.machineKey)/\(repo.projectId):\(shouldPrefetch ? 1 : 0)"
      }
      .sorted()
      .joined(separator: ",")
    return "\(scopeKey):\(reposKey)"
  }

  private func refreshWorkIntegrations() async {
    // At a launch the link is still being dialed: the checks below that need it
    // would find it down, and nothing runs them again.
    do { try await syncService.waitForResumingLink(targetProjectId: nil) } catch { return }
    // Every Back to the list comes through here.
    if let asked = bookkeeping.askedIntegrations, asked.key == workIntegrationsTaskKey,
       Date().timeIntervalSince(asked.at) < 60 { return }
    bookkeeping.askedIntegrations = (workIntegrationsTaskKey, Date())
    guard inputs.isAttached else {
      // Preserve detached Cursor-status reset (local state only, zero network).
      await syncService.refreshCursorCloudConnection()
      return
    }
    async let linear: Void = syncService.refreshLinearConnection()
    async let cursor: Void = syncService.refreshCursorCloudConnection()
    async let cloud: Void = syncService.refreshCloudAvailability()
    GitHubIssuesMenuAvailability.shared.refresh(sync: syncService, projectId: inputs.activeProjectId)
    _ = await (linear, cursor, cloud)
  }

  private func loadOlderRemoteChatsForSearch() async {
    guard hasActiveFilters,
          !inputs.remoteMachineRepos.isEmpty
    else { return }
    let requestedProjectId = inputs.activeProjectId
    let requestedAccountScopeId = inputs.accountScopeProjectId
    let accountGeneration = syncService.accountDataGeneration
    for repo in inputs.remoteMachineRepos {
      guard !Task.isCancelled,
            syncService.accountDataGeneration == accountGeneration,
            syncService.activeProjectId == requestedProjectId,
            syncService.activeAccountProjectId == requestedAccountScopeId
      else { return }
      guard syncService.hasMoreOlderChats(in: repo), !syncService.hasLoadedOlderChats(in: repo) else { continue }
      // Bounded single-page prefetch on search; users can pull more pages
      // explicitly with the Load More control without unbounded eager fetches.
      await syncService.loadOlderChats(in: repo)
    }
  }

  private var expandedMachineFilter: Set<String> {
    workExpandMachineFilter(
      workParseMachineFilter(machineFilterStorage),
      options: inputs.machineFilterOptions
    )
  }

  private var workspaceOwnerIncludedInFilter: Bool {
    guard inputs.activeProjectId != nil,
          inputs.workspaceListsWork,
          !inputs.isAccountProjectScope
    else { return false }
    let filter = expandedMachineFilter
    return filter.isEmpty || filter.contains(workOpenCheckoutFilterId)
  }

  private var workspaceHasMoreOlderSessions: Bool {
    workspaceOwnerIncludedInFilter && inputs.workHasMoreOlderSessions
  }

  private var filteredRemoteOlderChatRepos: [WorkRemoteMachineRepo] {
    filteredRemoteRepos(inputs.remoteOlderChatRepoIds)
  }

  /// The listed checkouts among `ids` that the Machine filter shows.
  private func filteredRemoteRepos(_ ids: Set<String>) -> [WorkRemoteMachineRepo] {
    guard !ids.isEmpty else { return [] }
    let filter = expandedMachineFilter
    return inputs.remoteMachineRepos.filter { repo in
      ids.contains(repo.id) && (filter.isEmpty || filter.contains(repo.machineKey))
    }
  }

  private var hasMoreRemoteOlderChats: Bool {
    !filteredRemoteOlderChatRepos.isEmpty
  }

  private var hasAnyMoreOlderWorkSessions: Bool {
    workspaceHasMoreOlderSessions || hasMoreRemoteOlderChats
  }

  private var isLoadingAnyMoreOlderWorkSessions: Bool {
    (workspaceOwnerIncludedInFilter && inputs.workLoadingMoreSessions)
      || !filteredRemoteRepos(inputs.remoteLoadingOlderChatRepoIds).isEmpty
  }

  /// True when older sessions can include non-settled rows (workspace owner hit
  /// the 200-row cap, or a remote fleet machine has unloaded roster chats).
  /// In that case Load More must be visible independent of Settled shelf state.
  private var hasMoreBeyondSettledShelf: Bool {
    (workspaceHasMoreOlderSessions && inputs.workOlderSessionsMode == .allHistory)
      || hasMoreRemoteOlderChats
  }

  @MainActor
  private func loadMoreWorkSessions() async {
    let loadFocused = workspaceHasMoreOlderSessions
    let remoteRepos = filteredRemoteOlderChatRepos
    guard loadFocused || !remoteRepos.isEmpty else { return }
    let syncService = self.syncService
    let requestedProjectId = inputs.activeProjectId
    let requestedAccountScopeId = inputs.accountScopeProjectId
    let accountGeneration = syncService.accountDataGeneration
    await withTaskGroup(of: Void.self) { group in
      if loadFocused {
        group.addTask { @MainActor in
          guard syncService.accountDataGeneration == accountGeneration,
                syncService.activeProjectId == requestedProjectId
          else { return }
          await syncService.loadOlderWorkSessions()
        }
      }
      for repo in remoteRepos {
        group.addTask { @MainActor in
          guard syncService.accountDataGeneration == accountGeneration,
                syncService.activeProjectId == requestedProjectId,
                syncService.activeAccountProjectId == requestedAccountScopeId
          else { return }
          await syncService.loadOlderChats(in: repo)
        }
      }
    }
  }

  /// Whether a chat destination's own computer is live. A chat on another
  /// computer follows that computer's link; the workspace owner's chats keep
  /// the workspace gate (connected and its project host ready).
  func workDestinationIsLive(sessionId: String, remoteChat: WorkChatCrossProjectContext?) -> Bool {
    guard let key = remoteChat?.machineKey ?? syncService.remoteChatMachineKey(sessionId: sessionId),
          key != syncService.workspaceMachineKey
    else { return inputs.isLive }
    return inputs.liveMachineKeys.contains(key)
  }

  init(
    syncService: SyncService,
    dictationController: DictationController,
    inputs: WorkHeapBoxed<WorkRootSyncInputs>,
    start: WorkListStart,
    path: Binding<NavigationPath>,
    cloudLaunchPageOpen: Binding<Bool>,
    firstReadPending: Binding<Bool>
  ) {
    self.syncService = syncService
    self.dictationController = dictationController
    drawnInputs = inputs
    self.start = start
    self._path = path
    self._cloudLaunchPageOpen = cloudLaunchPageOpen
    self._firstReadPending = firstReadPending
    _bookkeeping = State(initialValue: WorkRootBookkeeping(listRow: start.listRow))
    // The first frame: the list as last shown, under the filters it had.
    if let memory = start.memory {
      _sessions = State(initialValue: memory.sessions)
      _lanes = State(initialValue: memory.lanes)
      _archivedLanes = State(initialValue: memory.archivedLanes)
      _chatSummaries = State(initialValue: memory.chatSummaries)
      _pullRequests = State(initialValue: memory.pullRequests)
      _loadedProjectionProjectId = State(initialValue: memory.projectId)
      _sessionPresentation = State(initialValue: memory.presentation)
      _presented = State(initialValue: memory.presented)
    }
    let view = start.viewState
    _searchText = State(initialValue: view.searchText)
    _selectedLaneId = State(initialValue: view.laneFilter)
    _selectedStatusRawValue = State(initialValue: view.statusFilter)
    _sessionOrganizationRaw = State(initialValue: view.organization)
    _collapsedSectionIdsStorage = State(initialValue: view.collapsedSectionIds)
    _machineFilterStorage = State(initialValue: view.machineFilter)
    _foldBusyLanes = State(initialValue: view.foldBusyLanes)
    _workViewStateScopeKey = State(initialValue: start.viewStateScope)
    _openRouteBox = State(initialValue: start.openRoute.map { WorkHeapBoxed(wrappedValue: $0) })
  }

  static func == (lhs: WorkRootListScreen, rhs: WorkRootListScreen) -> Bool {
    (lhs.drawnInputs === rhs.drawnInputs || lhs.drawnInputs.wrappedValue == rhs.drawnInputs.wrappedValue)
      && lhs.syncService === rhs.syncService
      && lhs.dictationController === rhs.dictationController
  }

  // The five row sources. Each write bumps `projectionDataRevision`, which is
  // what the presentation rebuild keys on instead of the arrays themselves.
  @State var sessions: [TerminalSessionSummary] = [] {
    didSet {
      projectionDataRevision &+= 1
      entityDirectoryInputsRevision &+= 1
    }
  }
  @State var chatSummaries: [String: AgentChatSessionSummary] = [:] {
    didSet { projectionDataRevision &+= 1 }
  }
  @State var lanes: [LaneSummary] = [] {
    didSet {
      projectionDataRevision &+= 1
      entityDirectoryInputsRevision &+= 1
    }
  }
  /// The project's archived lanes. Their chats are kept, and Work files them
  /// under the lane's name rather than as orphaned sessions.
  @State var archivedLanes: [LaneSummary] = [] {
    didSet { projectionDataRevision &+= 1 }
  }
  /// ADE-mapped PRs (synced `pull_requests` table) used to tag each session's
  /// lane with its PR status next to the lane name. Combined with
  /// `syncService.laneGithubPrItems` for PRs opened outside ADE.
  @State var pullRequests: [PullRequestListItem] = [] {
    didSet { projectionDataRevision &+= 1 }
  }
  @State var projectionDataRevision = 0
  /// Bumps only when `lanes` or `sessions` changes, so `chatSummaries`,
  /// `pullRequests`, `archivedLanes`, and `optimisticSessions` churn does not
  /// invoke `WorkThreadEntityDirectory.shared.record`.
  @State var entityDirectoryInputsRevision = 0
  /// Terminal output revision, mirrored only while a search is typed (output
  /// is searchable). Terminal output streams constantly; nothing else here
  /// cares about it.
  @State var searchOutputRevision = 0
  /// Bookkeeping that must never invalidate the body.
  @State var bookkeeping: WorkRootBookkeeping
  @State var sessionPresentation = WorkRootSessionPresentation.empty
  @State var presented = WorkListPresented()
  @State var sessionPresentationRebuildTask: Task<Void, Never>?
  @State var sessionPresentationRebuildGeneration = 0
  /// Exactly one pending wait, armed only while something is actually snoozed
  /// and only at the nearest deadline. Not a poll.
  @State var snoozeRegroupTask: Task<Void, Never>?
  @State var snoozeEpoch = 0
  @State var errorMessage: String?
  /// The last pull couldn't read the account's machines or ADE Cloud computers.
  @State var cloudReadFailed = false
  // Scoped per project+host through `WorkViewStateStore` rather than held in
  // flat global `@AppStorage`, so switching projects or machines restores that
  // scope's view instead of carrying the previous one over.
  @State var searchText = ""
  @State var selectedLaneId = "all"
  @State private var selectedStatusRawValue = WorkSessionStatusFilter.all.rawValue
  @WorkBoxedState var renameTarget: TerminalSessionSummary?
  @State var renameText = ""
  @WorkBoxedState var stopRuntimeTarget: TerminalSessionSummary?
  /// A session of a deleted DAEX Cloud computer, asked about before its copy goes.
  @WorkBoxedState var savedCopyDeleteTarget: WorkSessionTarget?
  /// Session-menu sheets and prompts added for desktop parity.
  @WorkBoxedState var tagTarget: TerminalSessionSummary?
  @State var tagText = ""
  @WorkBoxedState var restartStopTurnTarget: TerminalSessionSummary?
  @WorkBoxedState var localHandoffSubject: WorkSessionHandoffSubject?
  @WorkBoxedState var autoHandoffSubject: WorkSessionHandoffSubject?
  @WorkBoxedState var crossMachineHandoffTarget: WorkCrossMachineHandoffTarget?
  /// A chat whose ADE Cloud computer sleeps or was deleted, for Hand off.
  @WorkBoxedState var cloudRestingMoveTarget: WorkCloudRestingMoveTarget?
  /// The saved copy of an ADE Cloud CLI or shell session, opened read-only.
  @WorkBoxedState var cloudSessionCopyRow: CloudSessionRow?
  @WorkBoxedState var pendingSyncPromptTarget: TerminalSessionSummary?
  /// Auto-handoff rule ids scoped to each chat, read once per list load so the
  /// menu can say "Edit auto handoff…" / "Remove auto handoff" without
  /// waiting on the host when it opens. Absent key = unknown.
  @State var autoHandoffRuleIdsBySession: [String: [String]] = [:]
  @State var optimisticSessions: [String: TerminalSessionSummary] = [:] {
    didSet { projectionDataRevision &+= 1 }
  }
  @State var refreshFeedbackToken = 0
  @State var isSelecting: Bool = false
  @State var selectedSessionIds: Set<String> = []
  /// Failures from an explicit user action (bulk selection commands and
  /// single-row lifecycle commands alike). Deliberately separate from
  /// `errorMessage`, which every successful projection load clears — an action
  /// the host rejected has to outlive the reload that reconciles the rollback.
  @State var actionErrorMessage: String?
  @State var menuQuestion: WorkMenuQuestion?
  @State var bulkExportShare: WorkArtifactShareItem?
  @State var bulkBusy: Bool = false
  @State var bulkDeleteConfirmPresented: Bool = false
  /// What the bulk delete question is about, taken when it opens.
  @State var bulkDeleteTargets: [WorkSessionTarget] = []
  @State var bulkPermanentDeleteIds: Set<String> = []
  @State var navigationMutationPending = false
  /// Coalesces expensive per-lane `listChatSessions` refreshes when the work projection bumps during CRDT sync.
  @State var lastCoalescedChatSummaryRefresh = Date.distantPast
  @State var lastWorkLocalProjectionReload = Date.distantPast
  @State var lastWorkProjectionReloadRevision: Int?
  /// Project scope currently represented by the local @State projections.
  /// This prevents an in-place project remap from briefly mixing old rows with
  /// the new project's live roster while the database reload catches up.
  @State var loadedProjectionProjectId: String?
  @SavedSetting(WorkArchiveMark.storageKey) var archivedSessionIdsStorage = ""
  /// Shared Work ↔ Lanes pin store (`ade.lanes.pinnedIds`). Both tabs read and
  /// toggle pins through `LanePins` so multi-checkout shared lane ids stay
  /// normalized to one base pin identity.
  @SavedSetting("ade.lanes.pinnedIds") private var pinnedLaneIdsStorage: String = ""
  @State var sessionOrganizationRaw = WorkSessionOrganization.byLane.rawValue
  /// By-lane "Fold busy lanes", scoped per project+host like the grouping.
  @State var foldBusyLanes = true
  @State var collapsedSectionIdsStorage = ""
  @State var machineFilterStorage = ""
  /// The project+host scope the five view-state properties above currently hold.
  @State private var workViewStateScopeKey: String?
  /// True while a lane deeplink is framing the view. Its filter reset is shown
  /// but never persisted, so following a notification cannot permanently
  /// overwrite the filters and grouping the user chose. Cleared once the user
  /// touches the filters themselves or the scope changes.
  @State var workViewStateDeeplinkActive = false
  /// Persisted base hidden beneath the current deeplink framing. User edits
  /// restore it first so changing one filter cannot save unrelated deeplink
  /// resets for grouping or collapsed sections.
  @WorkBoxedState var workViewStateBeforeDeeplink: WorkProjectViewState?
  @State var filterPanelOpen = false
  /// The Workstream Group editor sheet (create from a row, or edit a group).
  @WorkBoxedState var workGroupEditorTarget: WorkStreamGroupEditorTarget?
  /// A group waiting on the dissolve confirmation, with its chats.
  @WorkBoxedState var workGroupDissolveTarget: WorkStreamGroupDissolveTarget?
  @State var workGroupErrorMessage: String?
  /// Lead customization sheet target and error state.
  @WorkBoxedState var customizeLeadTarget: WorkSessionTarget?
  @WorkBoxedState var scoutLeadTarget: WorkSessionTarget?
  /// A Lead waiting on what its delete does with its threads.
  @WorkBoxedState var leadDeletePlan: WorkLeadDeletePlan?
  @State var leadErrorMessage: String?

  /// The one open chat, terminal or cloud launch page: pushed over the list on
  /// a phone, in the detail column on a wide display, nil when only the list
  /// shows. A fold moves it between the two and never clears it, and it alone
  /// decides what a later launch reopens (`openRouteChanged`).
  @State private var openRouteBox: WorkHeapBoxed<WorkSessionRoute>?
  var openRoute: WorkSessionRoute? {
    get { openRouteBox?.wrappedValue }
    nonmutating set {
      if openRouteBox?.wrappedValue != newValue { openRouteBox = newValue.map { WorkHeapBoxed(wrappedValue: $0) } }
    }
  }

  // Wide-only layout state. Every property here is inert on a phone-sized
  // display, where the chat is pushed exactly as it always was.
  /// The new-chat page the wide detail column is showing, beside the list.
  /// Wins over the selected chat while it is up; Cancel returns to it.
  @State var duoComposeRoute: WorkNewChatRoute?
  /// The new-chat page last pushed on the phone layout. `path` hides what it
  /// holds, so an unfold compares its top with this (`pushedComposeRoute`).
  @State private var lastPushedComposeRoute: WorkNewChatRoute?
  /// How many new-chat pages are on screen (pushed or in the column). A count,
  /// not a flag: a fold can show the new page before the old one goes.
  @State private var newChatPagesShown = 0
  /// The chat's tool column: what is open, and whether the sessions column is
  /// showing beside it. Opening a tool collapses the column fully (like the
  /// desktop sidebar); the chat header's sidebar toggle brings it back.
  @StateObject var duoPane = DuoWorkPaneModel()
  @State var duoShowsSessionList = true
  /// The wide split's last measured size and fold, so the sidebar toggle can
  /// answer "does the thread still get a readable width?" without guessing.
  @State var duoWideSize: CGSize = .zero
  @State var duoWideFold: DuoFold = .none
  /// Held landscape or held portrait, as last laid out.
  @State var duoWorkFamily: DuoFamily = .wide

  /// List or Board (desktop's view switch). Board shows only while no chat is
  /// open; it is a wide-display view, the phone keeps its list.
  @SavedSetting("ade.work.duo.viewMode") var duoViewModeRaw = DuoWorkViewMode.list.rawValue

  var selectedStatus: WorkSessionStatusFilter {
    get { WorkSessionStatusFilter(rawValue: selectedStatusRawValue) ?? .all }
    nonmutating set { selectedStatusRawValue = newValue.rawValue }
  }

  /// Scope the Work view state belongs to. Nil while no project is active, in
  /// which case nothing is written — a nil scope must never clobber a real
  /// project's saved view.
  private var currentWorkViewScopeKey: String? { syncService.workViewStateScope }

  var currentWorkViewState: WorkProjectViewState {
    WorkProjectViewState(
      searchText: searchText,
      laneFilter: selectedLaneId,
      statusFilter: selectedStatusRawValue,
      organization: sessionOrganizationRaw,
      collapsedSectionIds: collapsedSectionIdsStorage,
      machineFilter: machineFilterStorage,
      foldBusyLanes: foldBusyLanes
    )
  }

  /// Swaps the in-memory view state over to the active project+host, saving the
  /// outgoing scope first so switching away never drops what the user had.
  /// `handsOver`: the same project, now from the copy of a computer that just
  /// became the workspace owner. The view on screen stays and becomes that copy's.
  func applyWorkViewStateScope(handsOver: Bool = false) {
    let nextScope = currentWorkViewScopeKey
    guard nextScope != workViewStateScopeKey else { return }
    if workViewStateScopeKey != nil { persistWorkViewState() }
    workViewStateScopeKey = nextScope
    if handsOver, syncService.workspaceMachineKey != nil {
      rekeyWorkViewState()
      persistWorkViewState()
      return
    }
    workViewStateDeeplinkActive = false
    workViewStateBeforeDeeplink = nil
    transientAutoExpand = WorkTransientAutoExpandState()
    showWorkViewState(WorkViewStateStore.load(scope: nextScope))
  }

  /// The view's lane ids as the workspace owner's rows name them. Until that
  /// computer has told which folders it has, no id says if its lane is the open
  /// project's: they all stay, and this runs again when it has.
  func rekeyWorkViewState() {
    guard let machineKey = syncService.workspaceMachineKey else { return }
    let areKnown = syncService.workspaceCheckoutsAreKnown
    let isOther = { (laneId: String) in !areKnown || syncService.isLaneOfOtherCheckout(laneId) }
    workViewStateBeforeDeeplink = workViewStateBeforeDeeplink?
      .rekeyed(forWorkspaceMachine: machineKey, isLaneOfOtherCheckout: isOther)
    let current = currentWorkViewState
    let next = current.rekeyed(forWorkspaceMachine: machineKey, isLaneOfOtherCheckout: isOther)
    if next != current { showWorkViewState(next) }
  }

  private func showWorkViewState(_ next: WorkProjectViewState) {
    searchText = next.searchText
    selectedLaneId = next.laneFilter
    selectedStatusRawValue = next.statusFilter
    sessionOrganizationRaw = next.organization
    collapsedSectionIdsStorage = next.collapsedSectionIds
    machineFilterStorage = next.machineFilter
    foldBusyLanes = next.foldBusyLanes
  }

  var listChoices: WorkListChoices {
    WorkListChoices(
      laneId: selectedLaneId,
      status: selectedStatusRawValue,
      machines: machineFilterStorage,
      organization: sessionOrganizationRaw,
      foldBusyLanes: foldBusyLanes,
      pinnedLanes: workPinnedLaneIds,
      archived: archivedSessionIdsStorage
    )
  }

  func persistWorkViewState() {
    guard let scope = workViewStateScopeKey, !workViewStateDeeplinkActive else { return }
    WorkViewStateStore.save(
      WorkProjectViewState(
        searchText: searchText,
        laneFilter: selectedLaneId,
        statusFilter: selectedStatusRawValue,
        organization: sessionOrganizationRaw,
        collapsedSectionIds: collapsedSectionIdsStorage,
        machineFilter: machineFilterStorage,
        foldBusyLanes: foldBusyLanes
      ),
      scope: scope
    )
  }

  /// Ends transient deeplink framing without treating its reset values as user
  /// preferences. The next user mutation is applied on top of the saved base.
  func restoreWorkViewStateAfterDeeplink() {
    guard workViewStateDeeplinkActive else { return }
    let restored = workViewStateRestoringUserControl(
      savedBase: workViewStateBeforeDeeplink,
      current: currentWorkViewState
    )
    showWorkViewState(restored)
    workViewStateDeeplinkActive = false
    workViewStateBeforeDeeplink = nil
  }

  var workStatus: SyncDomainStatus {
    syncService.status(for: .work)
  }

  /// The socket, now: for the refreshes that start by themselves, which run
  /// again on connect. Read fresh rather than from `inputs`: action code checks
  /// it after awaits, when a captured `inputs` could be stale. What is drawn
  /// follows `inputs.isLive`.
  var isLive: Bool {
    #if DEBUG
    if WorkRootPreviewFixture.active?.forcesLive == true { return true }
    #endif
    return syncService.connectionState == .connected && syncService.projectHostIsLive
  }

  /// The open project's ADE Cloud launches that are not hidden.
  var cloudLaunchEntries: [AccountCloudLaunchStore.Entry] {
    guard let project = syncService.activeAccountProjectForCloud,
          let origin = project.canonicalCloudOrigin else { return [] }
    return cloudLaunches.entries(
      forOrigin: origin,
      instances: syncService.cloudServerInstances
    )
  }

  /// The launch rows the Work list shows: a launch whose chat already has its
  /// own row (its computer's roster lists it) gives way to that row. A
  /// status, lane or machine filter hides them (a launch has none of those
  /// yet); a search keeps the ones whose message or lane matches.
  var listedCloudLaunchEntries: [AccountCloudLaunchStore.Entry] {
    guard selectedStatus == .all, selectedLaneId == "all", machineFilterStorage.isEmpty else { return [] }
    let query = searchText.trimmingCharacters(in: .whitespacesAndNewlines)
    let entries = cloudLaunchEntries.filter { entry in
      // A lane launch that finished: the lane and its chats list on their own.
      if entry.isLane && entry.record?.reachedRunning == true { return false }
      guard !query.isEmpty else { return true }
      let lane = nonEmptyTrimmed(entry.record?.laneName) ?? entry.laneName ?? ""
      return entry.prompt.localizedCaseInsensitiveContains(query) || lane.localizedCaseInsensitiveContains(query)
    }
    guard entries.contains(where: { $0.record?.sessionId != nil }) else { return entries }
    let listed = Set(mergedSessions.map(\.id))
    return entries.filter { entry in
      guard let chatId = entry.record?.sessionId else { return true }
      return !listed.contains(chatId)
    }
  }

  /// Whether New chat can start: the project's computer is live, or ADE
  /// Cloud can take it (every signed-in account has ADE Cloud).
  var canStartNewChat: Bool {
    inputs.isLive || syncService.isAccountProjectScope || AccountService.shared.isSignedIn
  }

  /// What the list has to say when it has no rows.
  enum ListWithoutRows {
    /// Nothing was read for this project yet: only the background, for the
    /// moment the read takes.
    case unread
    /// The read found nothing, and the chats are still on their way.
    case loading
    /// There are none, or a filter hides them.
    case empty
  }

  var listWithoutRows: ListWithoutRows {
    guard presented.scope == syncService.screenScope else { return .unread }
    if presented.isEmpty || !mergedSessions.isEmpty { return .empty }
    return workReadIsComplete(inputs) ? .empty : .loading
  }

  /// The project's computer is off, so its chats left the list until it is
  /// back (`MachineRowState.off`), and no other computer has any.
  private var computerIsAway: Bool {
    inputs.activeProjectId != nil && !inputs.workspaceListsWork
      && inputs.remoteMachineRepos.isEmpty && mergedSessions.isEmpty
  }

  /// Whether finding no chats now means that there are none.
  func workReadIsComplete(_ inputs: WorkRootSyncInputs) -> Bool {
    guard inputs.activeProjectId != nil else { return inputs.accountReadEnded }
    // The phone keeps dialing a computer that is off. Nothing is on its way
    // until one of those answers, and that brings its rows back by itself.
    if !inputs.workspaceListsWork { return true }
    // Nor from one that is dialed for minutes: each try would show the loading
    // rows again.
    if !inputs.workspaceRowState.countsOnline { return true }
    switch inputs.workStatus.phase {
    case .hydrating, .syncingInitialData: return false
    case .disconnected: return !inputs.hostConnecting
    case .ready, .failed: return true
    }
  }

  var archivedSessionIds: Set<String> {
    resolvedWorkArchivedSessionIds(
      localStorage: archivedSessionIdsStorage,
      chatSummaries: effectiveChatSummaries,
      // The rows as listed: the open project can have a chat with the id of another copy's row.
      sessions: mergedSessions.isEmpty ? sessions + Array(optimisticSessions.values) : mergedSessions,
      openPlace: syncService.openProjectPlace
    )
  }

  /// Synthesized optimistic rows for offline chat creations awaiting sync,
  /// keyed by their synthetic session id.
  var pendingChatCreationOptimisticSessions: [String: TerminalSessionSummary] {
    var result: [String: TerminalSessionSummary] = [:]
    for creation in syncService.pendingChatCreations where workPendingChatCreationMatchesProject(
      creation,
      projectId: syncService.activeProjectId,
      projectRootPath: syncService.activeProjectRootPath
    ) {
      let plainLaneId = workParseRemoteLaneId(creation.laneId)?.laneId
      let lane = lanes.first(where: { $0.id == creation.laneId })
        ?? plainLaneId.flatMap { plain in
          lanes.first(where: { $0.id == plain || workParseRemoteLaneId($0.id)?.laneId == plain })
        }
      let session = workPendingChatCreationOptimisticSession(creation, lane: lane)
      result[session.id] = session
    }
    return result
  }

  var laneById: [String: LaneSummary] {
    sessionPresentation.laneById
  }

  var workOrderedLanes: [LaneSummary] {
    sessionPresentation.workOrderedLanes
  }

  /// PR status tag per lane id, merging ADE-mapped PRs with branch-matched
  /// GitHub PRs (same resolution the Lanes tab uses), so the Work session rows
  /// can show a minimal PR indicator beside the lane name.
  var lanePrTagsByLaneId: [String: LanePrTag] {
    sessionPresentation.lanePrTagsByLaneId
  }

  var mergedSessions: [TerminalSessionSummary] {
    sessionPresentation.mergedSessions
  }

  var displaySessions: [TerminalSessionSummary] {
    sessionPresentation.displaySessions
  }

  var hasActiveFilters: Bool {
    selectedStatus != .all
      || selectedLaneId != "all"
      || !machineFilterStorage.isEmpty
      || (!searchText.isEmpty && workSearchIsActive)
  }

  /// Key identifying the active search or filter combination for transient
  /// auto-expansion of matching shelves, lanes, groups, and quiet tails.
  /// Empty when no search or filter is active.
  private var workAutoExpandFilterKey: String {
    guard hasActiveFilters else { return "" }
    let query = searchText.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    return "\(query)\0\(selectedStatus.rawValue)\0\(selectedLaneId)\0\(machineFilterStorage)"
  }

  // No screen-wide live/attention rollup is derived here any more. The counts and
  // the "first session wanting you" lookups that used to hang off
  // `WorkRootSessionPresentation` fed only the deleted top-bar pill and its
  // duplicate chip; the bell's Activity drawer owns that job now, and it reads
  // the drawer's own model rather than this screen's projection.

  var sessionOrganizationBinding: Binding<WorkSessionOrganization> {
    Binding(
      // `.byLane`, not `.byStatus`: it is the real default in both the `@State`
      // above and `WorkProjectViewState.organization`. A fallback that disagrees
      // lets the rendered groups and the filter chip's selection show different
      // groupings for a frame whenever the stored raw value is unparseable.
      // Twin fallback in `WorkRootScreen+Actions.swift`.
      get: { WorkSessionOrganization(rawValue: sessionOrganizationRaw) ?? .byLane },
      set: {
        restoreWorkViewStateAfterDeeplink()
        sessionOrganizationRaw = $0.rawValue
      }
    )
  }

  var foldBusyLanesBinding: Binding<Bool> {
    Binding(
      get: { foldBusyLanes },
      set: {
        restoreWorkViewStateAfterDeeplink()
        foldBusyLanes = $0
      }
    )
  }

  var selectedStatusBinding: Binding<WorkSessionStatusFilter> {
    Binding(
      get: { selectedStatus },
      set: {
        restoreWorkViewStateAfterDeeplink()
        selectedStatus = $0
      }
    )
  }

  var searchTextBinding: Binding<String> {
    Binding(
      get: { searchText },
      set: {
        restoreWorkViewStateAfterDeeplink()
        searchText = $0
      }
    )
  }

  var machineFilterBinding: Binding<String> {
    Binding(
      get: { machineFilterStorage },
      set: {
        restoreWorkViewStateAfterDeeplink()
        machineFilterStorage = $0
      }
    )
  }

  var selectedLaneBinding: Binding<String> {
    Binding(
      get: { selectedLaneId },
      set: {
        restoreWorkViewStateAfterDeeplink()
        selectedLaneId = $0
      }
    )
  }

  var collapsedSectionIds: Set<String> {
    workParseCollapsedSectionIds(collapsedSectionIdsStorage)
  }

  func toggleCollapsed(_ id: String) {
    restoreWorkViewStateAfterDeeplink()
    var ids = collapsedSectionIds
    if ids.contains(id) {
      ids.remove(id)
    } else {
      ids.insert(id)
    }
    collapsedSectionIdsStorage = workSerializeCollapsedSectionIds(ids)
  }

  /// A quiet expansion belongs only to the current quiet spell. Once a lane or
  /// Workstream Group contains real work again, discard its inverted marker so
  /// the next all-quiet transition returns to the thin collapsed row.
  func pruneStaleQuietOpenMarkers(
    sessions: [TerminalSessionSummary],
    workStreamGroups: [WorkStreamGroupBucket] = [],
    chatSummaries summariesOverride: [String: AgentChatSessionSummary]? = nil,
    archivedSessionIds archivedOverride: Set<String>? = nil,
    showingArchived: Bool = false,
    organization: WorkSessionOrganization
  ) {
    let result = workPruneStaleQuietOpenMarkers(
      collapsedSectionIds: collapsedSectionIds,
      laneQuietReferenceSessions: sessions,
      workStreamGroups: workStreamGroups,
      chatSummaries: summariesOverride ?? effectiveChatSummaries,
      archivedSessionIds: archivedOverride ?? archivedSessionIds,
      showingArchived: showingArchived,
      organization: organization,
      now: Date()
    )
    if !result.removedMarkers.isEmpty {
      collapsedSectionIdsStorage = workSerializeCollapsedSectionIds(result.updatedIds)
      if var base = workViewStateBeforeDeeplink {
        var baseIds = workParseCollapsedSectionIds(base.collapsedSectionIds)
        baseIds.subtract(result.removedMarkers)
        base.collapsedSectionIds = workSerializeCollapsedSectionIds(baseIds)
        workViewStateBeforeDeeplink = base
      }
    }
  }

  func pushNewChatRoute() {
    // A lane of another folder on this computer opens that folder first.
    if workParseRemoteLaneId(selectedLaneId)?.machineKey == syncService.workspaceMachineKey,
       let lane = laneById[selectedLaneId] {
      startChatInLane(lane)
      return
    }
    let preferred = selectedLaneId == "all" ? nil : selectedLaneId
    pushNewChatRoute(preferredLaneId: preferred)
  }

  /// Same route, with the lane chosen by the caller rather than by the filter —
  /// the row menu's "Start chat in lane" targets the row's lane, not whatever
  /// the lane filter happens to be set to.
  func pushNewChatRoute(preferredLaneId: String?) {
    guard !navigationMutationPending else { return }
    navigationMutationPending = true
    Task { @MainActor in
      // Long-press menu actions fire mid-dismissal; pushing a route into that
      // animation is what the existing yield below is already guarding against.
      await Task.yield()
      if duoLayout.isWide {
        // The page opens in the detail column with the list beside it, as on
        // desktop. The tools pane belongs to the chat it was open for.
        if duoPane.isOpen { duoPane.close() }
        withAnimation(DuoWorkMetrics.paneMotion(reduceMotion: reduceMotion)) {
          duoComposeRoute = WorkNewChatRoute(preferredLaneId: preferredLaneId)
          if duoWorkFamily == .wide { duoShowsSessionList = true }
        }
      } else {
        let route = WorkNewChatRoute(preferredLaneId: preferredLaneId)
        lastPushedComposeRoute = route
        path.append(route)
      }
      navigationMutationPending = false
    }
  }

  var sessionGroups: [WorkSessionGroup] {
    sessionPresentation.sessionGroups
  }

  /// Every distinct Workstream Group the list currently holds, for the row
  /// menu's assignment list. Built once with the presentation, not per row.
  var workStreamGroupsForAssignment: [SessionWorkGroup] {
    sessionPresentation.workGroupsForAssignment
  }

  var workStreamGroups: [WorkStreamGroupBucket] {
    sessionPresentation.workStreamGroups
  }

  var activeWorkStreamGroups: [WorkStreamGroupBucket] {
    workStreamGroups.filter { $0.shelf == .active }
  }

  private func workStreamGroups(inShelfSection sectionId: String) -> [WorkStreamGroupBucket] {
    let shelf: WorkStreamGroupShelf
    switch sectionId {
    case workWorkingSectionId: shelf = .working
    case workSnoozedSectionId: shelf = .snoozed
    case workSettledSectionId: shelf = .settled
    default: return []
    }
    return workStreamGroups.filter { $0.shelf == shelf }
  }

  var activeLeadSessions: [TerminalSessionSummary] {
    sessionPresentation.leadSessions.map { sessionPresentation.rowById[$0.id] ?? $0 }
  }

  /// The row menu's group callbacks, typed once here so the row initializer
  /// (already at the type-checker's limit) only carries two plain values.
  var workGroupAssignHandler: (TerminalSessionSummary, SessionWorkGroup?) -> Void {
    { session, group in assignWorkGroup(session, group: group) }
  }

  var workGroupCreateHandler: (TerminalSessionSummary) -> Void {
    { session in
      workGroupEditorTarget = .create(
        sessionIds: [session.id],
        suggestedName: session.title
      )
    }
  }

  /// The chats the editor sheet should preview: for a create, the chats that
  /// will join; for an edit, the group's current members.
  func workGroupMemberLabels(_ target: WorkStreamGroupEditorTarget) -> [String] {
    let ids = Set(target.sessionIds)
    return sessionPresentation.mergedSessions.filter { ids.contains($0.id) }.map(\.title)
  }

  private var workFiltersClearRow: some View {
    workFilters(open: false)
  }

  var workFiltersSection: some View {
    workFilters(open: filterPanelOpen)
  }

  private func workFilters(open: Bool) -> some View {
    WorkFiltersSection(
      searchText: searchTextBinding,
      selectedLaneId: selectedLaneBinding,
      selectedStatus: selectedStatusBinding,
      organization: sessionOrganizationBinding,
      foldBusyLanes: foldBusyLanesBinding,
      filterOpen: open,
      activeFilterCount: workActiveFilterCount,
      machineFilter: machineFilterBinding,
      machineOptions: inputs.machineFilterOptions,
      lanes: workOrderedLanes,
      onClear: clearWorkFilters
    )
  }

  /// The groups on screen: lanes filed under the Working shelf render only
  /// while that shelf is expanded.
  var visibleSessionGroups: [WorkSessionGroup] {
    let groups = sessionGroups
    guard let shelf = groups.first(where: { $0.id == workWorkingSectionId }),
          workGroupIsCollapsed(shelf) else { return groups }
    return groups.filter { !$0.inWorkingShelf }
  }

  /// True when any visible Work row was started by a real Scout, so cold-launch
  /// into Work fetches `BotsStore.shared` automatically to hydrate mini avatars.
  private var hasVisibleScoutParentRow: Bool {
    visibleSessionGroups.contains { group in
      group.sessions.contains { nonEmptyTrimmed($0.parentBotId) != nil }
    }
  }

  /// The first shelf (Working, else Snoozed or Settled) draws the quiet zone's
  /// one rule, so all three sit together below it, as on desktop.
  var quietZoneStartGroupId: String? {
    sessionGroups.first(where: \.isShelf)?.id
  }

  /// Lanes the user has pinned, read from the Lanes tab's store.
  var workPinnedLaneIds: LanePins {
    LanePins(storage: pinnedLaneIdsStorage)
  }

  func toggleWorkPin(_ lane: LaneSummary) {
    var next = workPinnedLaneIds
    next.toggle(lane.id)
    pinnedLaneIdsStorage = next.storage
  }

  private var cover: WorkListCover {
    WorkListCover(path: $path, cloudLaunchPageOpen: $cloudLaunchPageOpen, firstReadPending: $firstReadPending)
  }

  /// The list reads and rebuilds. Not for a body: it does not run again when
  /// the tab changes or a page covers the list (`workTabTask`).
  var isWorkRootActive: Bool {
    start.tabIsActive && cover.listIsOpen
  }

  /// What the first build under a pushed chat reads from. It runs again when
  /// that changes, for as long as nothing was found.
  private var coveredFirstReadKey: String {
    "\(inputs.openScope ?? "")|\(inputs.rosterRevision)|\(inputs.workStatus.phase.rawValue)|\(inputs.accountReadEnded)|\(inputs.remoteMachineRepos.count)"
  }

  var sessionPresentationTaskKey: WorkRootSessionPresentationTaskKey {
    WorkRootSessionPresentationTaskKey(
      projectionDataRevision: projectionDataRevision,
      selectedLaneId: selectedLaneId,
      selectedStatus: selectedStatus,
      searchText: searchText,
      searchOutputRevision: workSearchIsActive ? searchOutputRevision : nil,
      archivedSessionIdsStorage: archivedSessionIdsStorage,
      sessionOrganizationRaw: sessionOrganizationRaw,
      machineFilterStorage: machineFilterStorage,
      sync: inputs,
      loadedProjectionProjectId: loadedProjectionProjectId,
      snoozeEpoch: snoozeEpoch,
      pinnedLaneIds: workPinnedLaneIds,
      foldBusyLanes: foldBusyLanes
    )
  }

  var workSearchIsActive: Bool {
    !searchText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
  }

  /// For actions: nil once a page covers the list.
  var workProjectionReloadKey: Int? {
    cover.listIsOpen ? syncService.workProjectionRevision : nil
  }

  private func noteListPlace() {
    bookkeeping.places.noteRest(scope: inputs.openScope)
  }

  /// The computer can be asked and no full read of the chats' summaries ran yet.
  private var awaitsFirstSummaries: Bool {
    isLive && bookkeeping.lastFullChatSummarySweep == .distantPast
  }

  var workSessionNavigationRequestKey: String? {
    inputs.workSessionNavigationRequestId
  }

  var workLaneNavigationRequestKey: String? {
    inputs.workLaneNavigationRequestId
  }

  var body: some View {
    let _ = (bookkeeping.inputs = inputs)
    let _ = (bookkeeping.drawnAt = Date())
    // Only the pages this list opens read the first, and the rows' ages move
    // with the second.
    let _ = (optimisticSessions.isEmpty, clockTick)
    return WorkRootOpenPagePart(screen: { self }, layout: duoLayout)
  }

  fileprivate var workRootLayout: some View {
    Group {
      // A stack built before its path has the open chat in it shows the list
      // and keeps it.
      if laidOutWide ?? duoLayout.isWide {
        duoWideBody
      } else {
        duoCompactBody
      }
    }
    // `objectWillChange` fires before the write; reading on the next main
    // queue turn sees the new value (and, unlike RunLoop.main, still runs
    // while the list is scrolling).
    .onReceive(PushNotificationService.shared.objectWillChange.receive(on: DispatchQueue.main)) { _ in
      let next = PushNotificationService.shared.mutedSessionIdsSnapshot
      if next != mutedSessionIds { mutedSessionIds = next }
    }
    .onChange(of: duoLayout.isWide, initial: true) { _, wide in
      adeWithoutAnimation {
        handleDuoWidthChange(wide)
        laidOutWide = wide
      }
    }
    // Here, not on the list: a `.task` on the list is cancelled while a chat
    // is pushed over it, so a request made from inside a chat (Chat Info's
    // child chat, the subagent breadcrumb's parent) waited until Back.
    .workTabTask(id: workSessionNavigationRequestKey) { request in
      guard request != nil else { return }
      await handleRequestedWorkSessionNavigation()
    }
    .modifier(WorkCoveredTask(key: coveredFirstReadKey, cover: cover) { key in
      guard key != nil else { return }
      await reloadFromPersistedProjection()
      scheduleSessionPresentationRebuild()
    })
    #if DEBUG
    .task(id: "\(duoLayout.isWide)|\(duoPreviewSelectionKey)") {
      if !duoLayout.isWide { applyDuoPreviewSelectionIfNeeded() }
    }
    #endif
  }

  /// What is open, kept from outside both layouts: a list under a pushed chat,
  /// or one a fold just replaced, does not see every change.
  fileprivate var workOpenPageTracking: some View {
    workRootLayout
      .modifier(WorkPageCountChange(path: $path) { newCount in
        // The launch page is only ever the one page on the stack; anything
        // else on it (a chat pushed on top, the compose page after a fold)
        // means the list is hidden again.
        if newCount != 1 { cloudLaunchPageOpen = false }
        // Back to the list. On a wide display an empty stack is the unfold,
        // which moved the chat into its column.
        if newCount == 0, !duoLayout.isWide { openRoute = nil }
      })
      .modifier(WorkOpenRouteTracking(route: $openRouteBox, scope: inputs.openScope) { old, new in
        openRouteChanged(from: old, to: new)
      })
      .onChange(of: WorkProjectScope(inputs)) { previous, scope in
        workProjectScopeChanged(from: previous, to: scope)
      }
      // From here: a covered list runs no tasks of its own.
      .onWorkTabChange(of: true, cover: cover) { active in
        guard active == nil else {
          refreshRowAges()
          return
        }
        bookkeeping.listReturned = true
        bookkeeping.listIsMoving = false
      }
      // An outside tap closes the Hub over this tab: its chat goes on in the
      // update that uncovers it, so the list is not seen on the way.
      .onWorkTabChange(of: true) { active in
        guard active != nil, path.isEmpty, duoComposeRoute == nil,
              let chat = WorkLaunchChat.linked(syncService),
              openRoute?.sessionId != chat.route.sessionId else { return }
        showLinkedPage(chat.route)
      }
      // A chat a launch reopened keeps the list from ever appearing, and the
      // list is what goes to a lane.
      .onWorkTabChange(of: inputs.workLaneNavigationRequestId) { requestId in
        if requestId != nil, !duoLayout.isWide, !path.isEmpty { path = NavigationPath() }
      }
      // A launch sent from the Hub: its page opens once its account project
      // shows here, after the scope change above has reset the open page.
      .onChange(of: WorkCloudLaunchPageRequestScope(
        request: cloudLaunches.pageRequest,
        accountScopeId: inputs.accountScopeProjectId,
        projectId: inputs.activeProjectId
      ), initial: true) { _, scope in
        guard let request = scope.request,
              scope.projectId == nil,
              scope.accountScopeId == request.accountProjectId
        else { return }
        cloudLaunches.clearPageRequest(request)
        Task { @MainActor in
          await Task.yield()
          guard cloudLaunches.entries.contains(where: { $0.launchId == request.launchId }) else { return }
          openCloudLaunch(request.launchId)
        }
      }
  }

  /// The way back to the list draws none of it, so the ages in its rows ("5m")
  /// are brought up to date right after.
  private func refreshRowAges() {
    Task { @MainActor in
      try? await Task.sleep(for: .milliseconds(600))
      guard isWorkRootActive, Date().timeIntervalSince(bookkeeping.drawnAt) > 20 else { return }
      clockTick &+= 1
    }
  }

  /// The one place that acts on what is open: the chat just left counts as
  /// seen, and the open one is what a later launch reopens.
  private func openRouteChanged(from old: WorkOpenRouteKey, to new: WorkOpenRouteKey) {
    if let left = old.route?.sessionId, left != new.route?.sessionId {
      // Leaving a chat is what marks it seen (desktop stamps the same moment):
      // everything it showed, including output that landed while the user was
      // reading, no longer holds its lane out of the shelf. The stamp lives
      // outside the rebuild key, so re-derive the folds now.
      WorkSeenStore.stamp([left])
      if isWorkRootActive { scheduleSessionPresentationRebuild() }
    }
    let store = AppRestorationStore.shared
    // From the Hub a launch opens the Hub (`persistProjectRouteMarker` drops
    // the project and its chat). Closing the Hub saves what is still open here.
    guard !new.hubPresented else {
      store.setRoute(nil as WorkSavedRemoteChat?, for: .work, scope: new.scope)
      return
    }
    // Another machine's terminal is not restored at launch: the restore opens
    // chats and the workspace owner's sessions. A launch page is not either:
    // no machine knows its id.
    guard let route = new.route, route.remoteTerminal == nil,
          workCloudLaunchId(routeSessionId: route.sessionId) == nil
    else {
      syncService.clearOpenWorkSessionRoute()
      store.setRoute(nil as WorkSavedRemoteChat?, for: .work, scope: new.scope)
      return
    }
    // Another machine's chat saves its machine, so a launch never reads it
    // from the workspace owner.
    let machineKey = route.remoteChat?.machineKey
    syncService.persistOpenWorkSessionRoute(sessionId: route.sessionId, machineKey: machineKey)
    store.setRoute(
      machineKey.map {
        WorkSavedRemoteChat(sessionId: route.sessionId, machineKey: $0, projectId: route.remoteChat?.projectId)
      },
      for: .work,
      scope: new.scope
    )
  }

  private func workProjectScopeChanged(from previous: WorkProjectScope, to scope: WorkProjectScope) {
    guard scope.showsAnotherProject(than: previous) else {
      // A machine switch changes the filters' scope without changing the project.
      applyWorkViewStateScope()
      return
    }
    #if DEBUG
    // A fixture keeps one project for its whole run (`WorkListPreviewHost`);
    // a flicker of the active id must not pop its open chat.
    if WorkRootPreviewFixture.active != nil { return }
    #endif
    let handsOver = scope.keepsOpenPage(from: previous) {
      syncService.accountProjectForActiveProject()?.id
    }
    adeWithoutAnimation { applyWorkViewStateScope(handsOver: handsOver) }
    // A new-chat page whose own picker changed the project stays, alone:
    // a chat under it belongs to the project just left.
    let compose = (duoLayout.isWide ? duoComposeRoute : pushedComposeRoute).flatMap {
      $0.id == WorkNewChatPoseCarry.shared.projectChangePageId ? $0 : nil
    }
    if let compose, path.count > 1 {
      adeWithoutAnimation { path = NavigationPath([compose]) }
    }
    adeWithoutAnimation {
      if !handsOver || compose != nil { openRoute = nil }
      if !handsOver, compose == nil {
        duoComposeRoute = nil
        path = NavigationPath()
        cloudLaunchPageOpen = false
      }
      showProjectRows(keepingShown: handsOver)
    }
    // A live stream belongs to a lane of the project just left.
    LiveStage.shared.end()
  }

  /// Today's layout, unchanged: one column, the chat pushed over the list.
  private var duoCompactBody: some View {
    let _ = ScrollDiagnostics.shared.count(.workListBody)
    return StackOpensWithPages(path: $path) {
      ScrollViewReader { proxy in
        WorkRootListSessionMenuPart(screen: { self }, proxy: proxy, duoColumn: false)
          .modifier(WorkListOpensWhereLeft(
            keeper: bookkeeping.places, proxy: proxy, hasRows: !sessionPresentation.mergedSessions.isEmpty
          ))
          .onScrollPhaseChange { _, phase in
            if phase.isScrolling {
              ScrollDiagnostics.shared.scrollBegan("work-list")
            } else {
              ScrollDiagnostics.shared.scrollEnded("work-list")
            }
          }
          .onAppear {
            ScrollDiagnostics.shared.enter(.workList)
          }
          .onDisappear {
            ScrollDiagnostics.shared.scrollEnded("work-list")
            ScrollDiagnostics.shared.leave(.workList)
          }
      }
    }
    .environment(\.workCompactEdgeRail, duoLayout.hasEdgeRail)
    // The native root tab bar survives a push, so a chat would sit above the
    // five app tabs. Any pushed Work route (chat, new chat, import) hides it.
    // Emitted from the tab's own root, not only from the destination: a
    // destination preference is not reliably visible to the `TabView`. A
    // display with an edge rail keeps it: the rail is the tab bar there, and
    // hiding it leaves an empty glass capsule under the composer.
    .modifier(WorkHidesTabBar(path: $path, hasEdgeRail: duoLayout.hasEdgeRail))
  }

  /// The Duo's inner display: two sibling navigation stacks, never one stack
  /// around both, because iOS lays the TRAILING stack's toolbar along the
  /// curved edge as the vertical rail (see DuoWorkSplit.swift).
  /// - Held landscape: the sessions column | the detail column (a chat with
  ///   its tools pane, the new-chat page, the board, or the empty state).
  /// - Held portrait: the detail column full width, the sessions column an
  ///   overlay its sidebar button brings in.
  ///
  /// The sessions list is always mounted, collapsed or not: its list carries
  /// the screen's data tasks and alerts, exactly as the phone's list does under
  /// a pushed chat.
  private var duoWideBody: some View {
    GeometryReader { proxy in
      let fold = DuoFoldReading.fold(in: proxy)
      let family = duoFamily(fold: fold)
      let listFits = duoSessionsColumnFits(size: proxy.size, fold: fold)
      ZStack {
        duoColumns(family: family, fold: fold, size: proxy.size)
        if !path.isEmpty {
          // Anything still pushed (a fixture's delayed open) covers the
          // columns as it does on the phone. Its root is clear, so a back
          // swipe reveals the columns, which never left.
          NavigationStack(path: $path) {
            Color.clear
              .containerBackground(.clear, for: .navigation)
              .toolbar(.hidden, for: .navigationBar)
              .navigationDestination(for: WorkSessionRoute.self) { route in
                sessionDestinationView(route, inColumn: false)
              }
              .navigationDestination(for: WorkNewChatRoute.self) { route in
                newChatDestination(route)
              }
          }
          .transition(.move(edge: .trailing))
        }
      }
      .animation(DuoWorkMetrics.paneMotion(reduceMotion: reduceMotion), value: path.isEmpty)
      .environment(\.duoWorkFamily, family)
      // Every one of these four is the hardware moving, never the user, so
      // none of them animates: a spring started here is still running when the
      // next frame of the rotation arrives, and the layout ends up chasing two
      // targets at once. The column is simply where the new posture puts it.
      .onGeometryChange(for: CGSize.self) { $0.size } action: { size in
        if duoWideSize != size { adeWithoutAnimation { duoWideSize = size } }
      }
      .onChange(of: fold) { _, next in
        if duoWideFold != next { adeWithoutAnimation { duoWideFold = next } }
      }
      .onChange(of: family, initial: true) { _, next in
        adeWithoutAnimation { handleDuoFamilyChange(next, listFits: listFits) }
      }
      // Turning the open display upright narrows the screen: the chat keeps a
      // readable width and the sessions column steps aside (and comes back
      // when the room does).
      .onChange(of: listFits, initial: true) { _, fits in
        guard family == .wide, !duoPane.isOpen else { return }
        adeWithoutAnimation { duoShowsSessionList = fits }
      }
      // Opening the tools pane cedes the sessions column, exactly like the
      // desktop sidebar; closing it hands the column back (held landscape
      // only: held portrait the list is an overlay that is already away).
      // Set in the pane's own open/close, not in an onChange after it: the
      // list then goes in the same transaction as the pane arrives, instead of
      // a beat later with the pane pushed half off-screen meanwhile.
      .onAppear {
        adeWithoutAnimation {
          duoWideFold = fold
          duoWideSize = proxy.size
        }
        duoPane.willChangeOpen = { [duoWorkFamilyBox = $duoWorkFamily, list = $duoShowsSessionList, reduceMotion] open in
          guard duoWorkFamilyBox.wrappedValue == .wide else { return }
          withAnimation(DuoWorkMetrics.paneMotion(reduceMotion: reduceMotion)) {
            list.wrappedValue = !open
          }
        }
      }
    }
    .background(ADEColor.pageBackground)
    .task(id: duoPreviewSelectionKey) { applyDuoPreviewSelectionIfNeeded() }
    .duoReplacesStack(duoDetailStack)
  }


  /// What the detail column shows, in priority order.
  private enum DuoDetail {
    case compose(WorkNewChatRoute)
    case chat(WorkSessionRoute)
    case board
    case empty
  }

  /// The chat beside the list in the wide split already shows the wake
  /// (or the failed wake) of the computer it lives on.
  private var splitChatShowsWakeStatus: Bool {
    guard duoLayout.isWide, duoComposeRoute == nil, let route = openRoute else { return false }
    let key = route.remoteChat?.machineKey
      ?? syncService.remoteChatMachineKey(sessionId: route.sessionId)
      ?? syncService.workspaceMachineKey
    return syncService.wakingCloudMachineName(fleetKey: key) != nil
      || syncService.cloudWakeFailure(fleetKey: key) != nil
  }

  private var duoDetail: DuoDetail {
    if let route = duoComposeRoute { return .compose(route) }
    if let route = openRoute { return .chat(route) }
    if duoViewMode == .board { return .board }
    return .empty
  }

  /// Which navigation stack the detail column holds (`duoDetailColumn`).
  private var duoDetailStack: String {
    switch duoDetail {
    case .compose: return "compose"
    case .chat(let route): return route.openId.uuidString
    case .board, .empty: return ""
    }
  }

  @ViewBuilder
  private func duoColumns(family: DuoFamily, fold: DuoFold, size: CGSize) -> some View {
    if family == .tall {
      duoTallColumns(size: size)
    } else {
      duoWideColumns(fold: fold, size: size)
    }
  }

  /// Sessions | detail. The list keeps its slot when it collapses, at zero
  /// width, so its tasks keep running and its scroll position stays.
  private func duoWideColumns(fold: DuoFold, size: CGSize) -> some View {
    let column = DuoWorkMetrics.sessionsColumn(total: size.width, fold: fold)
    // The board is the whole screen, as on desktop: no list beside it.
    let listShown: Bool = {
      if case .board = duoDetail { return false }
      return duoShowsSessionList
    }()
    return HStack(spacing: 0) {
      // The list is always laid out at the column's full width; collapsing
      // only narrows the window onto it. A list whose own width animated from
      // zero kept rows (and its header) sized to a mid-animation width.
      duoSessionsColumn
        .frame(width: column.width)
        .frame(width: listShown ? column.width : 0, alignment: .leading)
        .mask { Rectangle().ignoresSafeArea() }
        .opacity(listShown ? 1 : 0)
        .allowsHitTesting(listShown)
        .accessibilityHidden(!listShown)
      if listShown {
        DuoSeam(axis: .vertical, foldRect: column.fold)
      }
      duoDetailColumn
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }
    // No `.animation(_:value: listShown)` here: `duoShowsSessionList` is
    // written by the posture as well as by the user, and the modifier animated
    // both — a fold or a rotation sprang the column in and out while the window
    // was still resizing. Every write the user makes (the sidebar button, the
    // tools pane ceding the column, a new-chat page, Import) carries its own
    // `withAnimation`, so those still slide.
  }

  /// Held portrait: the detail full width, and the list as an overlay column
  /// the sidebar button brings in. With nothing open the list is the page.
  private func duoTallColumns(size: CGSize) -> some View {
    let listIsPage: Bool = {
      if case .empty = duoDetail { return true }
      return false
    }()
    let overlayShown = duoShowsSessionList && !listIsPage
    let overlayWidth = min(DuoWorkMetrics.listWidth, size.width * 0.6)
    return ZStack(alignment: .leading) {
      duoDetailColumn
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .opacity(listIsPage ? 0 : 1)
        .allowsHitTesting(!listIsPage && !overlayShown)
      if overlayShown {
        Color.black.opacity(0.18)
          .ignoresSafeArea()
          .onTapGesture { toggleDuoSessionsColumn() }
          .transition(.opacity)
          .accessibilityLabel("Hide chats")
          .accessibilityAddTraits(.isButton)
      }
      duoSessionsColumn
        .frame(width: listIsPage ? size.width : overlayWidth)
        .background(ADEColor.pageBackground.ignoresSafeArea())
        // A mask that reaches into the safe area: the column's navigation bar
        // lives there, and a plain clip would cut it off.
        .mask {
          RoundedRectangle(cornerRadius: listIsPage ? 0 : 28, style: .continuous)
            .ignoresSafeArea()
        }
        .shadow(color: .black.opacity(overlayShown ? 0.18 : 0), radius: 24, x: 6)
        .padding(listIsPage ? 0 : 8)
        .offset(x: listIsPage || overlayShown ? 0 : -(overlayWidth + 40))
        .allowsHitTesting(listIsPage || overlayShown)
        .accessibilityHidden(!(listIsPage || overlayShown))
    }
    .animation(DuoWorkMetrics.paneMotion(reduceMotion: reduceMotion), value: overlayShown)
    .animation(DuoWorkMetrics.paneMotion(reduceMotion: reduceMotion), value: listIsPage)
  }

  /// The sessions column, as the real list: filters, grouping, row menus and
  /// every list-level task stay exactly as they are in the compact layout. Only
  /// the chrome is native (see `duoSessionsToolbar`).
  private var duoSessionsColumn: some View {
    NavigationStack {
      ScrollViewReader { proxy in
        WorkRootListSessionMenuPart(screen: { self }, proxy: proxy, duoColumn: true)
          .modifier(WorkListOpensWhereLeft(
            keeper: bookkeeping.places, proxy: proxy, hasRows: !sessionPresentation.mergedSessions.isEmpty
          ))
          .duoLeadingColumnContent()
      }
    }
  }

  @ViewBuilder
  private var duoDetailColumn: some View {
    switch duoDetail {
    case .compose(let route):
      duoComposeColumn(route)
    case .chat(let route):
      sessionDestinationView(route, inColumn: true)
    case .board, .empty:
      // One case, so one NavigationStack across List ⇄ Board: a stack swapped
      // in under the edge bar drops its rail-top item (New Chat) to an empty
      // bubble at the bottom of the column.
      duoBoardOrEmptyColumn(isBoard: { if case .board = duoDetail { return true } else { return false } }())
    }
  }

  /// The phone's new-chat page, in the detail column beside the list, as
  /// desktop opens a new chat. Picking a chat in the list puts it away (no
  /// Cancel of its own); starting the chat turns it into that chat, in place.
  private func duoComposeColumn(_ route: WorkNewChatRoute) -> some View {
    NavigationStack {
      newChatDestination(route)
        .toolbar {
          // Activity and Settings are in the sessions ⋯, not on the rail.
          DuoAppTabsToolbar(includesUtilities: !duoLayout.hasEdgeBar)
        }
        .modifier(duoShowSessionsItem)
    }
    // Import session (pushed from this page) takes the whole screen for its
    // list | preview, as desktop's dialog does; the list comes back after.
    .environment(\.workImportClaimsFullWidth) { claims in
      withAnimation(DuoWorkMetrics.paneMotion(reduceMotion: reduceMotion)) {
        duoShowsSessionList = claims ? false : duoWorkFamily == .wide
      }
    }
    .id(route.preferredLaneId ?? "-")
  }

  /// The board, or nothing picked (a quiet note in the middle of the column),
  /// in the detail column. The rail keeps New Chat and the app tabs in both;
  /// the board adds ‹ project logo, "Work" and the List | Board switch.
  private func duoBoardOrEmptyColumn(isBoard: Bool) -> some View {
    NavigationStack {
      Group {
        if isBoard {
          duoBoardContent
            // The board has no list beside it to say this.
            .safeAreaInset(edge: .top, spacing: 0) { workAwayComputerLine }
            .toolbar {
              DuoHubBackToolbarItem()
              duoBoardHeaderItem
            }
        } else {
          DuoWorkEmptyDetail(
            canCreate: canStartNewChat,
            showsNewChatButton: true,
            onNewChat: pushNewChatRoute
          )
          .modifier(duoShowSessionsItem)
        }
      }
      .navigationTitle(isBoard ? "Board" : "")
      .navigationBarTitleDisplayMode(.inline)
      .toolbar(removing: .title)
      .toolbar {
        // Never on the edge bar: opening New chat swaps this stack for the
        // compose one, and the edge bar then dropped the rail-top item to an
        // empty glass circle over the composer. The sessions column's header,
        // the empty state and the board header carry New chat there.
        if isBoard && !duoLayout.hasEdgeBar {
          ToolbarItem(placement: .topBarTrailing) { duoNewChatRailButton }
        }
        // Activity and Settings are in the sessions ⋯, not on the rail.
        DuoAppTabsToolbar(includesUtilities: !duoLayout.hasEdgeBar)
      }
    }
  }

  private func workHydrationNotice(listEmpty: Bool) -> SyncDomainFailureNotice? {
    return inputs.hostUnreachable || inputs.suppressHydrationNotices
      ? nil
      : adeVisibleHydrationNotice(
        inputs.workStatus.inlineHydrationFailureNotice(for: .work),
        statusError: inputs.workStatus.lastError,
        connecting: inputs.hostConnecting,
        hasVisibleRows: !listEmpty
      )
  }

  private var workLoadError: String? {
    inputs.workStatus.phase == .ready && !inputs.hostUnreachable ? errorMessage : nil
  }

  private var workCloudReadFailure: String {
    "\(Brand.name) couldn't read your machines and \(Brand.cloudName) computers, so a new one may be missing."
  }

  /// What the header says while the list has rows: they may be out of date.
  /// With no rows to move, the same failure is a card in the list.
  private var workHeaderNotice: WorkHeaderNotice? {
    guard !displaySessions.isEmpty else { return nil }
    if let notice = workHydrationNotice(listEmpty: false) {
      return WorkHeaderNotice(title: notice.title, message: notice.message, technicalDetail: notice.technicalDetail) {
        Task { await reload(refreshRemote: true) }
      }
    }
    if cloudReadFailed {
      return WorkHeaderNotice(title: Brand.cloudName, message: workCloudReadFailure) {
        Task { await refreshFromPullGesture() }
      }
    }
    if let workLoadError {
      return WorkHeaderNotice(title: "Couldn't load your chats", message: workLoadError) {
        Task { await reload(refreshRemote: true) }
      }
    }
    return nil
  }

  @ViewBuilder
  private var workReadFailures: some View {
    // With no computer connected too: this read goes to the account server.
    if cloudReadFailed {
      workLoadFailure(title: Brand.cloudName, message: workCloudReadFailure) {
        Task { await refreshFromPullGesture() }
      }
    }

    if let loadError = workLoadError {
      workLoadFailure(title: "Work view error", message: loadError) {
        Task { await reload(refreshRemote: true) }
      }
    }
  }

  @ViewBuilder
  private var workEmptyChats: some View {
    if computerIsAway, let trouble = inputs.workspaceTrouble {
      ADEEmptyStateView(
        symbol: "wifi.slash",
        title: "Can’t reach \(inputs.workspaceMachineName)",
        message: trouble.message ?? "Pair this phone with it again.",
        tint: ADEColor.warning,
        centered: true
      ) {
        Button {
          syncService.presentSettings(.machines)
        } label: {
          Text(trouble.needsPairing ? "Pair again" : "Show machine").frame(minHeight: 44)
        }
        .buttonStyle(ADEKitButtonStyle(prominent: true))
      }
    } else if computerIsAway {
      ADEEmptyStateView(
        symbol: "wifi.slash",
        title: "No computer connected",
        message: "Connect a computer to see this project’s chats",
        tint: ADEColor.warning,
        centered: true
      ) {
        Button {
          guard syncService.activeHostProfile != nil else {
            syncService.presentSettings(.machines)
            return
          }
          Task {
            await syncService.reconnectIfPossible(userInitiated: true)
            await reload(refreshRemote: true)
          }
        } label: {
          Text("Connect a computer").frame(minHeight: 44)
        }
        .buttonStyle(ADEKitButtonStyle(prominent: true))
      }
    } else if let title = awayComputerTitle, !hasActiveFilters {
      // Not "no chats": it may have some, and it can't say now.
      ADEEmptyStateView(
        symbol: "terminal",
        title: title,
        message: inputs.workspaceUpdatingLine != nil
          ? "Your chats show again as soon as the update finishes."
          : "Your chats show again as soon as it answers",
        centered: true
      )
    } else {
      workNoChats
    }
  }

  /// Over the rows while the open project's own computer is away. Those rows
  /// open and are not dimmed; this one line says how fresh they are.
  @ViewBuilder
  private var workAwayComputerLine: some View {
    if let title = awayComputerLineTitle {
      let listsItsRows = displaySessions.contains { workParseRemoteLaneId($0.laneId) == nil }
      let detail = inputs.workspaceUpdatingLine != nil
        ? "These are the chats it last sent. They update again as soon as the update finishes."
        : "These are the chats it last sent."
      WorkAwayComputerLine(title: title, detail: listsItsRows ? detail : nil)
    }
  }

  /// Nil too while the empty list's own card says it.
  private var awayComputerLineTitle: String? {
    guard let title = awayComputerTitle else { return nil }
    guard displaySessions.isEmpty, !hasActiveFilters, listedCloudLaunchEntries.isEmpty,
          listWithoutRows == .empty, workHydrationNotice(listEmpty: true) == nil,
          !cloudReadFailed, workLoadError == nil
    else { return title }
    return nil
  }

  private var awayComputerTitle: String? {
    guard inputs.activeProjectId != nil, !inputs.isAccountProjectScope else { return nil }
    switch inputs.workspaceRowState {
    case .connected, .off: return nil
    case .cached: return "\(inputs.workspaceMachineName) is offline"
    case .holding, .redialing: return inputs.workspaceUpdatingLine ?? "Reconnecting to \(inputs.workspaceMachineName)…"
    case .updating: return inputs.workspaceUpdatingLine ?? "Updating \(inputs.workspaceMachineName)…"
    }
  }

  private var workNoChats: some View {
    ADEEmptyStateView(
      symbol: inputs.isLive ? "bubble.left.and.bubble.right" : "terminal",
      title: workSessionEmptyStateTitle(status: selectedStatus, searchText: searchText, hasFilters: hasActiveFilters),
      message: workSessionEmptyStateMessage(
        status: selectedStatus,
        searchText: searchText,
        hasFilters: hasActiveFilters,
        isLive: inputs.isLive,
        cloudOnly: AccountService.shared.isSignedIn && !syncService.accountHasOwnComputer(AccountService.shared.machines)
      ),
      centered: true
    ) {
      if hasActiveFilters {
        // The rows exist; a filter hides them. Offer the way back.
        Button {
          withAnimation(reduceMotion ? nil : .snappy(duration: 0.18)) { clearWorkFilters() }
        } label: {
          Text("Clear filters").frame(minHeight: 44)
        }
        .buttonStyle(ADEKitButtonStyle(prominent: true))
      } else {
        Button {
          pushNewChatRoute()
        } label: {
          Text("New chat").frame(minHeight: 44)
        }
        .buttonStyle(ADEKitButtonStyle(prominent: true))
        .disabled(!canStartNewChat)
      }
    }
  }

  @ViewBuilder
  private var duoBoardContent: some View {
    if !displaySessions.isEmpty {
      duoBoardCards
    } else {
      switch listWithoutRows {
      case .unread:
        Color.clear
      case .loading:
        ADECardSkeleton(rows: 3).padding()
      case .empty:
        let notice = workHydrationNotice(listEmpty: true)
        VStack(spacing: 0) {
          if let notice {
            ADEFlatInlineNotice(notice: notice, retry: { Task { await reload(refreshRemote: true) } })
              .padding(.horizontal, 16)
          }
          workReadFailures
          if notice == nil && !cloudReadFailed && workLoadError == nil {
            workEmptyChats.padding()
          }
        }
      }
    }
  }

  private var effectiveChatSummaries: [String: AgentChatSessionSummary] {
    sessionPresentation.mergedSessions.isEmpty ? chatSummaries : sessionPresentation.effectiveChatSummariesById
  }

  private var duoBoardCards: some View {
    let _ = bookkeeping.rowCapabilities.startPass()
    let leadIds = Set(activeLeadSessions.map(\.id))
    let topLevel = displaySessions
      .filter { sessionPresentation.topLevelDisplaySessionIds.contains($0.id) && !leadIds.contains($0.id) }
      .map { sessionPresentation.rowById[$0.id] ?? $0 }
    let board = duoWorkBoardColumns(
      sessions: topLevel,
      chatSummaries: effectiveChatSummaries,
      archivedSessionIds: archivedSessionIds,
      laneWaitingReasonByLaneId: workLaneWaitingReasonByLaneId(lanes: lanes, pullRequests: pullRequests),
      busySubagentParentIds: sessionPresentation.busySubagentParentIds
    )
    let noted = firstRowsOfAwayComputers(board.columns.flatMap(\.sessions))
    return DuoWorkBoard(
      columns: board.columns,
      waitingReasons: board.waitingReasons,
      laneColor: { session in
        laneById[session.laneId].map { LaneColorPalette.displayColor(forHex: $0.color) }
      },
      leadsHeader: {
        WorkLeadsShelf(
          leads: activeLeadSessions,
          chatSummaries: effectiveChatSummaries,
          subagentMarkByParentId: sessionPresentation.subagentMarkByParentId,
          selectedSessionId: openRoute?.sessionId,
          duoCompact: false,
          onOpen: { openSession($0) },
          menuRow: leadMenuRow
        )
      },
      card: { session in
        steadySessionRow(sessionListRow(
          session,
          compact: false,
          showsLaneIdentity: true,
          boardCard: true,
          carriesNote: noted.contains(session.id)
        ))
      }
    )
  }

  @ToolbarContentBuilder
  private var duoBoardHeaderItem: some ToolbarContent {
    #if compiler(>=6.4) && !ADE_IOS_SDK_27_0
    if #available(iOS 27.1, *) {
      ToolbarItem(placement: .topBarLeading) { duoBoardHeader }
        .sharedBackgroundVisibility(.hidden)
        .axisBehavior(.horizontalOnly)
    } else {
      ToolbarItem(placement: .topBarLeading) { duoBoardHeader }
        .sharedBackgroundVisibility(.hidden)
    }
    #else
    ToolbarItem(placement: .topBarLeading) { duoBoardHeader }
      .sharedBackgroundVisibility(.hidden)
    #endif
  }

  private var duoBoardHeader: some View {
    HStack(spacing: 14) {
      Text("Work")
        .font(.system(size: 22, weight: .heavy, design: .rounded))
        .foregroundStyle(ADEColor.textPrimary)
        .fixedSize()
        .accessibilityAddTraits(.isHeader)
      Picker("View", selection: duoViewModeBinding) {
        ForEach(DuoWorkViewMode.allCases) { mode in
          Text(mode.title).tag(mode)
        }
      }
      .pickerStyle(.segmented)
      .frame(width: 150)
      if let workHeaderNotice { WorkHeaderNoticeButton(notice: workHeaderNotice) }
      if duoLayout.hasEdgeBar {
        Button(action: pushNewChatRoute) {
          Image(systemName: "square.and.pencil")
            .font(.system(size: 17, weight: .medium))
            .foregroundStyle(canStartNewChat ? ADEColor.textPrimary : ADEColor.textMuted)
            .frame(width: 36, height: 36)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(!canStartNewChat)
        .accessibilityLabel("New chat")
      }
    }
  }

  /// The detail column's way back to the list while the list is away.
  private var duoShowSessionsItem: DuoShowSessionsItem {
    DuoShowSessionsItem(shown: !duoShowsSessionList) { toggleDuoSessionsColumn() }
  }

  /// Held portrait with nothing open, the list is the whole page: it carries
  /// the app tabs itself, and has no column to collapse.
  private var duoListIsPage: Bool {
    guard duoWorkFamily == .tall else { return false }
    if case .empty = duoDetail { return true }
    return false
  }

  /// New Chat as the rail's one filled circle.
  private var duoNewChatRailButton: some View {
    // A plain toolbar button: the edge bar lifts a custom-styled item
    // (.glassProminent) out of the rail as an empty floating capsule.
    Button("New chat", systemImage: "square.and.pencil", action: pushNewChatRoute)
      .disabled(!canStartNewChat)
      .accessibilityIdentifier("Duo.Work.Rail.NewChat")
  }

  /// The sidebar button (the sessions column's own, or the chat's when the
  /// column is away). Held landscape, hiding the list gives the thread its
  /// width back, and showing it must not squeeze the thread below something
  /// readable: when the pane is the reason it would, the pane gives way. Held
  /// portrait it slides the overlay in and out.
  private func toggleDuoSessionsColumn() {
    withAnimation(DuoWorkMetrics.paneMotion(reduceMotion: reduceMotion)) {
      if duoShowsSessionList {
        duoShowsSessionList = false
      } else {
        duoShowsSessionList = true
        if duoWorkFamily == .wide, duoPane.isOpen, duoChatWidthWithList() < DuoWorkMetrics.minChatWidth {
          duoPane.close()
        }
      }
    }
  }

  /// The thread's width if the sessions column were showing now, with the pane
  /// still open. The pane's own width rule is shared, so the two cannot
  /// disagree about whether everything fits.
  private func duoChatWidthWithList() -> CGFloat {
    let total = duoWideSize.width
    guard total > 0 else { return DuoWorkMetrics.minChatWidth }
    let list = DuoWorkMetrics.sessionsColumn(total: total, fold: duoWideFold).width
    let detail = max(0, total - list - 1)
    // With the list beside them the hinge is too close for a split on it:
    // the thread and the pane share what is left half and half.
    return DuoWorkMetrics.wideSplit(width: detail, fold: .none, hingeX: nil).chat
  }

  /// Side by side on every open, flat display, held either way (an iPad too);
  /// stacked (tools over the chat) only while the hinge is bent with the fold
  /// across the screen: laptop. (Tent shows the front screen.)
  private func duoFamily(fold: DuoFold) -> DuoFamily {
    #if DEBUG
    if DuoWorkPreviewState.forceStacked, WorkRootPreviewFixture.active != nil { return .tall }
    #endif
    return fold.isStacked && duoLayout.bend > 0 ? .tall : .wide
  }

  /// Whether the sessions column leaves the chat a readable width. Held
  /// upright the Duo is about as wide as an iPad mini: the column starts away.
  private func duoSessionsColumnFits(size: CGSize, fold: DuoFold) -> Bool {
    // Book-folded the two pages are the list and the chat, always.
    if case .sideBySide = fold { return true }
    let column = DuoWorkMetrics.sessionsColumn(total: size.width, fold: fold)
    return size.width - column.width >= DuoWorkMetrics.comfortableChatWidth
  }

  /// Rotating between held landscape and held portrait resets what the list
  /// is: a column beside the chat, or an overlay that starts away.
  private func handleDuoFamilyChange(_ family: DuoFamily, listFits: Bool) {
    guard duoWorkFamily != family else { return }
    duoWorkFamily = family
    switch family {
    case .tall:
      duoShowsSessionList = false
    case .wide:
      duoShowsSessionList = !duoPane.isOpen && listFits
    case .compact:
      break
    }
  }

  /// A width change is the one moment the two layouts disagree about where the
  /// open chat lives. Carrying it over keeps unfolding from dumping the reader
  /// back on the list.
  ///
  /// Call it inside `adeWithoutAnimation`: it pushes and pops the stack, and
  /// animated, closing the Duo showed the phone's list for a beat and then slid
  /// the chat in over it. The chat has to simply already be there.
  private func handleDuoWidthChange(_ wide: Bool) {
    guard wide else {
      // Folding back to the phone layout carries the open chat (or the
      // new-chat page) into the stack, so the reader does not land back on
      // the list.
      if path.isEmpty {
        if let route = openRoute {
          path.append(route)
          if workCloudLaunchId(routeSessionId: route.sessionId) != nil {
            cloudLaunchPageOpen = true
          }
        }
        if let compose = duoComposeRoute {
          lastPushedComposeRoute = compose
          path.append(compose)
        }
      }
      duoComposeRoute = nil
      return
    }
    // A tool was open before the fold: keep the column collapsed so the split
    // does not have to give up room it had already ceded.
    duoShowsSessionList = !duoPane.isOpen
    // The open chat (`openRoute`) is in the column already, with the list
    // beside it; the board would hide that list.
    if openRoute != nil, duoViewMode == .board { duoViewModeRaw = DuoWorkViewMode.list.rawValue }
    // A new-chat page pushed on the phone is the column's new-chat page.
    if let compose = pushedComposeRoute {
      duoComposeRoute = compose
    }
    if !path.isEmpty { path = NavigationPath() }
  }

  /// The new-chat page on top of the phone layout's stack, if it is there.
  private var pushedComposeRoute: WorkNewChatRoute? {
    guard let route = lastPushedComposeRoute, !path.isEmpty else { return nil }
    var expected = path
    expected.removeLast()
    expected.append(route)
    return expected == path ? route : nil
  }

  /// Re-selects the fixture chat on a `duo-*` screenshot, and nothing at all in
  /// a real run.
  private var duoPreviewSelectionKey: String {
    #if DEBUG
    guard WorkRootPreviewFixture.active != nil else { return "" }
    return "\(mergedSessions.count)|\(openRoute?.sessionId ?? "-")"
    #else
    ""
    #endif
  }

  private func applyDuoPreviewSelectionIfNeeded() {
    #if DEBUG
    guard WorkRootPreviewFixture.active != nil else { return }
    // The phone layout (closed Duo, any iPhone): the fixture chat pushed, as
    // a tap on its row would.
    if !duoLayout.isWide {
      if !DuoWorkPreviewState.pushedCompact, path.isEmpty,
         let requested = DuoWorkPreviewState.sessionId,
         mergedSessions.contains(where: { $0.id == requested }) {
        DuoWorkPreviewState.pushedCompact = true
        let route = WorkSessionRoute(sessionId: requested)
        openRoute = route
        path.append(route)
      }
      return
    }
    if DuoWorkPreviewState.compose, duoComposeRoute == nil {
      DuoWorkPreviewState.compose = false
      duoComposeRoute = WorkNewChatRoute(preferredLaneId: nil)
    }
    if openRoute == nil, let requested = DuoWorkPreviewState.sessionId,
       let session = mergedSessions.first(where: { $0.id == requested }) {
      duoSelectSession(session)
    }
    if DuoWorkPreviewState.collapsed, duoShowsSessionList {
      duoShowsSessionList = false
    }
    #endif
  }

  /// The sessions column's toolbar, Voice Memos' list column: the sidebar
  /// button as a glass circle at the top-left; Filter and ⋯ (with the List |
  /// Board switch) as one glass capsule and New Chat as its own on the right;
  /// the large "Work" title under them, and the search field under that.
  /// Nothing at the bottom: the column's bottom bar would cross the screen.
  @ToolbarContentBuilder
  private var duoSessionsToolbar: some ToolbarContent {
    if isSelecting {
      ToolbarItem(placement: .cancellationAction) {
        Button("Cancel", action: exitSelectionMode)
      }
    } else {
      // ‹ project logo (back to the Hub), then "Work".
      ToolbarItem(placement: .topBarLeading) {
        HStack(spacing: 6) {
          WorkHeaderProjectButton(iconDataUrl: inputs.projectIconDataUrl, action: workHeaderActions.onBackToHub)
          Text("Work")
            .font(.system(size: 22, weight: .heavy, design: .rounded))
            .foregroundStyle(ADEColor.textPrimary)
            .lineLimit(1)
            .fixedSize()
            .accessibilityAddTraits(.isHeader)
        }
        .padding(.horizontal, 4)
      }
      .sharedBackgroundVisibility(.hidden)
      if !duoListIsPage {
        ToolbarItem(placement: .topBarTrailing) {
          Button(duoWorkFamily == .tall ? "Hide chats" : "Collapse sidebar", systemImage: "sidebar.left") {
            ADEHaptics.light()
            toggleDuoSessionsColumn()
          }
          .accessibilityIdentifier("Duo.Work.SessionsCollapse")
        }
      }
      if duoListIsPage {
        DuoAppTabsToolbar(includesUtilities: !duoLayout.hasEdgeBar)
      }
    }
  }

  /// The sessions column's first header row: ‹ project logo (back to the
  /// Hub) and "Work", with the sidebar button on the column's trailing
  /// margin.
  private var duoSessionsTitleRow: some View {
    HStack(spacing: 6) {
      WorkHeaderProjectButton(iconDataUrl: inputs.projectIconDataUrl, action: workHeaderActions.onBackToHub)
      Text("Work")
        .font(.system(size: 22, weight: .heavy, design: .rounded))
        .foregroundStyle(ADEColor.textPrimary)
        .lineLimit(1)
        .accessibilityAddTraits(.isHeader)
      if let workHeaderNotice { WorkHeaderNoticeButton(notice: workHeaderNotice) }
      Spacer(minLength: 8)
      Button {
        ADEHaptics.light()
        toggleDuoSessionsColumn()
      } label: {
        Image(systemName: "sidebar.left")
          .font(.system(size: 17, weight: .medium))
          .foregroundStyle(ADEColor.textPrimary)
          .frame(width: 32, height: 44)
          .contentShape(Rectangle())
      }
      .buttonStyle(.plain)
      .accessibilityLabel(duoWorkFamily == .tall ? "Hide chats" : "Collapse sidebar")
      .accessibilityIdentifier("Duo.Work.SessionsCollapse")
    }
    .padding(.horizontal, 16)
    .frame(minHeight: 52)
    // On the bar's row, level with the chat's title capsule (and the tools
    // pane's header) on the right: the column hides its bar, so it takes the
    // bar's place itself.
    .padding(.top, duoLayout.hasEdgeBar ? 20 : 0)
  }

  /// The sessions column's second header row, the phone's: search with the
  /// filter chip inside it, New chat, and ⋯ (with the List | Board switch).
  private var duoSessionsSearchRow: some View {
    HStack(spacing: 8) {
      WorkHeaderSearchField(
        searchText: searchTextBinding,
        filterOpen: $filterPanelOpen,
        activeFilterCount: workActiveFilterCount
      )
      Button(action: pushNewChatRoute) {
        Image(systemName: "square.and.pencil")
          .font(.system(size: 18, weight: .medium))
          .foregroundStyle(canStartNewChat ? ADEColor.textPrimary : ADEColor.textMuted)
          .frame(width: 32, height: 44)
          .contentShape(Rectangle())
      }
      .buttonStyle(.plain)
      .disabled(!canStartNewChat)
      .accessibilityLabel("New chat")
      .accessibilityIdentifier("Duo.Work.NewChat")
      WorkHeaderOverflowMenu(
        showsLinear: inputs.showsLinear,
        showsCursorCloud: inputs.showsCursorCloud,
        showsGitHubIssues: inputs.showsGitHubIssues,
        showsCloud: inputs.showsCloud,
        actions: workHeaderActions,
        viewMode: duoViewModeBinding
      )
    }
    .padding(.horizontal, 16)
    .padding(.bottom, 6)
  }

  /// The chat awaits one constructor in both layouts; only the chrome and the
  /// wide extras differ. Split out so a pushed chat and a column chat cannot
  /// drift on the data they hand the destination.
  @ViewBuilder
  private func sessionDestinationView(_ route: WorkSessionRoute, inColumn: Bool) -> some View {
    if let launchId = workCloudLaunchId(routeSessionId: route.sessionId) {
      // A chat still starting on ADE Cloud: its page, until the chat runs.
      WorkCloudLaunchPendingScreen(
        launchId: launchId,
        navigationChrome: inColumn ? .column : .pushedDetail,
        onBack: inColumn ? { duoClearSelection() } : nil,
        onChatReady: { chatId, wake in await openLaunchedCloudChat(chatId, fromLaunch: launchId, wake: wake) }
      )
      .id(route.openId)
    } else if let remoteTerminal = route.remoteTerminal {
      // Another machine's terminal: it streams from its own machine.
      terminalDestination(remoteTerminal.session, context: remoteTerminal.commandContext, routeOpenId: route.openId, inColumn: inColumn)
        .machineVersionGate(machineKey: remoteTerminal.machineKey, onLeave: inColumn ? { if openRoute?.openId == route.openId { duoClearSelection() } } : nil)
        .environment(\.workSessionActionsMenu, sessionActionsProvider)
        .environmentObject(syncService)
        .environmentObject(dictationController)
        .id(route.openId)
    } else {
      focusedSessionDestinationView(route, inColumn: inColumn)
    }
  }

  /// How a terminal a start just made opens, from its row's machine.
  private func startedTerminalOpening(_ session: TerminalSessionSummary) -> WorkStartedTerminalOpening {
    guard workIsRemoteMachineTerminalRow(session) else { return .projectLink }
    return startedRemoteTerminalContext(for: session).map(WorkStartedTerminalOpening.streamed) ?? .throughRow(laneId: session.laneId)
  }

  /// How a terminal a start this phone ran opens (`terminalOpening`, the
  /// Hub's rule too); a hand-over with no machine reads its row's.
  private func phoneLaunchTerminalOpening(_ handOver: WorkPhoneLaunchHandOver, session: TerminalSessionSummary) -> WorkStartedTerminalOpening {
    handOver.terminalOpening(sync: syncService) ?? startedTerminalOpening(session)
  }

  /// The terminal a CLI start this phone ran made, in place of its page.
  @ViewBuilder
  private func phoneLaunchTerminalView(_ session: TerminalSessionSummary, handOver: WorkPhoneLaunchHandOver, routeOpenId: UUID, inColumn: Bool) -> some View {
    switch phoneLaunchTerminalOpening(handOver, session: session) {
    case .projectLink:
      terminalDestination(session, context: nil, routeOpenId: routeOpenId, inColumn: inColumn)
    case .streamed(let remote):
      terminalDestination(remote.session, context: remote.commandContext, routeOpenId: routeOpenId, inColumn: inColumn)
        .machineVersionGate(machineKey: remote.machineKey, onLeave: inColumn ? { if openRoute?.openId == routeOpenId { duoClearSelection() } } : nil)
        .environmentObject(syncService)
    case .throughRow(let laneId):
      ADEEmptyStateView(symbol: "terminal", title: "CLI started", message: "It runs on its machine.", centered: true) {
        Button {
          openRemoteMachineTerminal(sessionId: session.id, laneId: laneId)
        } label: {
          Text("Open").frame(minHeight: 44)
        }
        .buttonStyle(ADEKitButtonStyle(prominent: true))
      }
      .frame(maxWidth: workChatBodyWidth)
      .padding(.horizontal, 16)
      .frame(maxWidth: .infinity)
      .adeAtmosphericBackground(.subtle)
      .workSessionNavigationChrome(mode: inColumn ? .column : .pushedDetail, title: "CLI", trailingControls: { EmptyView() })
    }
  }

  private func terminalDestination(
    _ session: TerminalSessionSummary, context: WorkChatCrossProjectContext?, routeOpenId: UUID, inColumn: Bool
  ) -> some View {
    WorkSessionDestinationView(
      sessionId: session.id,
      initialOpeningPrompt: nil,
      initialSession: session,
      initialChatSummary: nil,
      isLive: workDestinationIsLive(sessionId: session.id, remoteChat: context),
      navigationChrome: inColumn ? .column : .pushedDetail,
      lanes: workOrderedLanes.isEmpty ? lanes : workOrderedLanes,
      crossProjectContext: context,
      duoPane: inColumn ? duoPane : nil,
      duoPaneOpen: inColumn && duoPane.isOpen,
      duoShowsSidebar: inColumn && duoShowsSessionList,
      onDuoToggleSidebar: inColumn ? { toggleDuoSessionsColumn() } : nil,
      onDuoBack: inColumn ? { if openRoute?.openId == routeOpenId { duoClearSelection() } } : nil
    )
  }

  /// Another computer's chat, read from that computer's roster. The list's
  /// own rows exist only while the list is built, and a launch's page opens
  /// its chat from under it. Only the copy the route names counts, so
  /// the chat's reads and sends stay with its own computer.
  private func liveRemoteRosterChat(_ route: WorkSessionRoute) -> (repo: WorkRemoteMachineRepo, chat: RemoteRosterChat)? {
    guard let remote = route.remoteChat, let machineKey = remote.machineKey else { return nil }
    return syncService.workShownRemoteChat(
      sessionId: route.sessionId, machineKey: machineKey, projectId: remote.projectId
    )
  }

  @ViewBuilder
  private func focusedSessionDestinationView(_ route: WorkSessionRoute, inColumn: Bool) -> some View {

    // Never another machine's terminal row: it is a roster stub with no PTY,
    // and its terminal cannot stream from the workspace owner.
    let rosterRow = liveRemoteRosterChat(route)
    // Nor another copy's chat with the same id.
    let listedSession = optimisticSessions[route.sessionId]
      ?? mergedSessions.first(where: { row in
        row.id == route.sessionId && !workIsRemoteMachineTerminalRow(row)
          && (rosterRow == nil || row.checkoutProjectId == rosterRow?.repo.projectId)
      })
    let liveRemote = listedSession == nil ? rosterRow : nil
    let initialSession = listedSession
      ?? liveRemote.map { workRemoteChatRow($0.chat, in: $0.repo) }
      ?? syncService.chatLaunchEntry(sessionId: route.sessionId).map(workChatLaunchOptimisticSession)
      // The chat a launch reopened: the list has no rows yet.
      ?? start.restoredSession(route.sessionId)
    // A chat still being launched into a new lane shows its setup first;
    // the same session id then hands over to the ordinary destination. A
    // start this phone ran hands over to the chat or terminal it made, in
    // place of its page.
    WorkChatLaunchGate(sessionId: route.sessionId) { handOver in
      if let handOver, let terminal = handOver.terminal {
        phoneLaunchTerminalView(terminal, handOver: handOver, routeOpenId: route.openId, inColumn: inColumn)
      } else {
        focusedChatDestination(
          route,
          handOver: handOver,
          initialSession: initialSession,
          liveRemote: liveRemote,
          inColumn: inColumn
        )
      }
    }
    .id(route.openId)
    // Chat Info's child chats, read from the same rows this list holds: a
    // nested subagent is listed nowhere else, and a child on another machine
    // keeps its namespaced lane id so opening it goes to that machine.
    .environment(\.workChatChildRoster, workChatChildRoster(
      parentId: route.sessionId,
      sessions: mergedSessions,
      parentOnlySessions: sessionPresentation.parentOnlySessions,
      chatSummaries: effectiveChatSummaries,
      archivedSessionIds: sessionPresentation.archivedSessionIds,
      workspaceMachineKey: syncService.workspaceMachineKey,
      sharedChatIds: sessionPresentation.sharedChatIds,
      now: Date()
    ))
    // The chat's ⋯ is the list row's own menu (Select aside), wired to the
    // same actions, so the two can never offer different things.
    .environment(\.workSessionActionsMenu, sessionActionsProvider)
    .environmentObject(syncService)
    .environmentObject(dictationController)
  }

  private var sessionActionsProvider: WorkSessionActionsMenuProvider {
    WorkSessionActionsMenuProvider { session in
      // A streamed terminal can share its id with the open checkout.
      let row = isChatSession(session) ? mergedSessions.first(where: { $0.id == session.id }) : nil
      return sessionListRow(
        row ?? session,
        compact: false,
        showsLaneIdentity: true,
        // Read live, not from the list's copy: the open chat observes the push
        // service itself and rebuilds its ⋯ the moment a mute flips, which can
        // run before the list's copy catches up.
        mutedSessionIds: PushNotificationService.shared.mutedSessionIdsSnapshot,
        // The same for what the chat's computer offers.
        asksCapabilities: true,
        // The list can hold another copy's row for the open chat, or an older
        // one: the menu takes the open chat's own place and role.
        place: syncService.place(ofSession: session.id),
        openLead: .some(session.lead)
      )
    }
  }

  /// The chat a route shows, or the chat a start this phone ran handed over.
  private func focusedChatDestination(
    _ route: WorkSessionRoute,
    handOver: WorkPhoneLaunchHandOver?,
    initialSession: TerminalSessionSummary?,
    liveRemote: (repo: WorkRemoteMachineRepo, chat: RemoteRosterChat)?,
    inColumn: Bool
  ) -> some View {
    let sessionId = handOver?.sessionId ?? route.sessionId
    // A launch's page opens before its chat's copy is known.
    let launched = handOver != nil || syncService.chatLaunchEntry(sessionId: sessionId) != nil
    let remoteChat = route.remoteChat ?? (launched ? startedRemoteChat(sessionId) : nil)
    return WorkSessionDestinationView(
      sessionId: sessionId,
      initialOpeningPrompt: handOver != nil ? handOver?.openingPrompt : route.openingPrompt,
      // The start sent the first message itself.
      initialOpeningPromptDispatchHandled: handOver != nil || route.openingPromptDispatchHandled,
      initialOpeningDeliveryState: handOver != nil ? handOver?.deliveryState : route.openingDeliveryState,
      initialOpeningAttachments: handOver?.attachments ?? route.openingAttachments,
      initialSession: handOver?.chat.map { makeOptimisticSession(for: $0) } ?? initialSession,
      initialChatSummary: handOver?.chat
        // The list's summaries go by the chat's id alone, which another copy's
        // chat can have.
        ?? liveRemote?.chat.rosterChatSummary
        ?? effectiveChatSummaries[sessionId]
        ?? chatSummaries[sessionId]
        ?? workRemoteMachineRosterChat(sessionId: sessionId, in: inputs.remoteMachineRepos)?.rosterChatSummary,
      isLive: workDestinationIsLive(sessionId: sessionId, remoteChat: remoteChat),
      navigationChrome: inColumn ? .column : .pushedDetail,
      // `sessionPresentationTaskKey` goes nil once a screen is pushed off the
      // root, so `workOrderedLanes` stops refreshing there — fall back to the
      // live `lanes` when the presentation-derived order isn't available.
      lanes: workOrderedLanes.isEmpty ? lanes : workOrderedLanes,
      crossProjectContext: remoteChat,
      duoPane: inColumn ? duoPane : nil,
      duoPaneOpen: inColumn && duoPane.isOpen,
      duoShowsSidebar: inColumn && duoShowsSessionList,
      onDuoToggleSidebar: inColumn ? { toggleDuoSessionsColumn() } : nil,
      onDuoBack: inColumn ? { if openRoute?.openId == route.openId { duoClearSelection() } } : nil
    )
    .equatable()
    .machineVersionGate(laneId: initialSession?.laneId, onLeave: inColumn ? { if openRoute?.openId == route.openId { duoClearSelection() } } : nil)
  }

  /// Where a chat just started from this phone lives, when that is not the open
  /// project: another machine, or another copy on the workspace owner.
  private func startedRemoteChat(_ sessionId: String) -> WorkChatCrossProjectContext? {
    syncService.remoteMachineChat(sessionId: sessionId).map(WorkChatCrossProjectContext.init(remote:))
  }

  @ViewBuilder
  private func newChatDestination(_ route: WorkNewChatRoute) -> some View {
    WorkNewChatScreen(
      lanes: workOrderedLanes.isEmpty ? lanes : workOrderedLanes,
      preferredLaneId: route.preferredLaneId,
      pageId: route.id,
      activeProjectId: inputs.activeProjectId,
      activeProjectRootPath: inputs.activeProjectRootPath,
      onStarted: { summary, opener, openerDispatchHandled, openerDeliveryState, openerAttachments in
        let sessionId = summary.sessionId
        let trimmed = opener.trimmingCharacters(in: .whitespacesAndNewlines)
        optimisticSessions[sessionId] = makeOptimisticSession(for: summary)
        chatSummaries[sessionId] = summary
        syncService.cacheChatSummary(summary)
        // Left meanwhile: the chat shows in the list only.
        guard newChatPageShows() else {
          Task { @MainActor in await reload(refreshRemote: true) }
          return
        }
        // Replace the new-chat page with the live session view so hitting
        // Back goes to the sidebar, not to an empty "Start a new chat"
        // form.
        await showNewChatRoute(WorkSessionRoute(
          sessionId: sessionId,
          remoteChat: startedRemoteChat(sessionId),
          openingPrompt: trimmed.isEmpty ? nil : trimmed,
          openingPromptDispatchHandled: openerDispatchHandled,
          openingDeliveryState: openerDeliveryState,
          openingAttachments: openerAttachments
        ))
        Task { @MainActor in
          await reload(refreshRemote: true)
        }
      },
      onCliStarted: { session in
        guard newChatPageShows() else {
          if !workIsRemoteMachineTerminalRow(session) { optimisticSessions[session.id] = session }
          Task { @MainActor in await reload(refreshRemote: true) }
          return
        }
        switch startedTerminalOpening(session) {
        case .projectLink:
          optimisticSessions[session.id] = session
          await showNewChatRoute(WorkSessionRoute(sessionId: session.id))
        case .streamed(let remote):
          await showNewChatRoute(WorkSessionRoute(sessionId: session.id, remoteTerminal: remote))
        case .throughRow(let laneId):
          // Leave the compose page; the open lands once that machine is workspace.
          if duoLayout.isWide { duoComposeRoute = nil } else { path = NavigationPath() }
          openRemoteMachineTerminal(sessionId: session.id, laneId: laneId)
        }
        Task { @MainActor in
          await reload(refreshRemote: true)
        }
      },
      onChatImported: { summary in
        let chatSessionId = summary.sessionId
        optimisticSessions[chatSessionId] = makeOptimisticSession(for: summary)
        chatSummaries[chatSessionId] = summary
        syncService.cacheChatSummary(summary)
        guard newChatPageShows() else {
          Task { @MainActor in await reload(refreshRemote: true) }
          return
        }
        await showNewChatRoute(WorkSessionRoute(sessionId: chatSessionId, remoteChat: startedRemoteChat(chatSessionId)))
        Task { @MainActor in
          await reload(refreshRemote: true)
        }
      },
      onRefreshLanes: { await reload(refreshRemote: true) },
      onLaunchStarted: { snapshot in
        // Open the chat now under the session id the host reserved. The
        // gate on the route shows the lane setup until the agent starts.
        let sessionId = snapshot.chatSessionId
        guard newChatPageShows() else { return }
        await showNewChatRoute(WorkSessionRoute(sessionId: sessionId, remoteChat: startedRemoteChat(sessionId)))
      },
      onCloudLaunchStarted: { launchId in
        // As a launch on a computer of your own: the chat's page opens now,
        // with the message and the setup steps, and becomes the chat once
        // its new computer runs it.
        guard newChatPageShows() else { return }
        await Task.yield()
        // Checked again after the yield: a tap in that turn may have left.
        guard newChatPageShows() else { return }
        openCloudLaunch(launchId)
      }
    )
    .onAppear { newChatPagesShown += 1 }
    .onDisappear { newChatPagesShown = max(0, newChatPagesShown - 1) }
    .environmentObject(syncService)
    .environmentObject(dictationController)
  }

  /// Whether a new-chat page is still what the person sees. A start that
  /// finishes after they left it (Back, another chat, the list, a page
  /// pushed on top, another tab) never replaces the page they are on: the
  /// new chat or launch then shows in the Work list only.
  private func newChatPageShows() -> Bool {
    newChatPagesShown > 0
  }

  /// A chat a cloud launch just started lives on its lane's computer, not on
  /// this tab's machine: open its Work row, which routes to that computer.
  /// The launch gate (`connectComputer`) answers `ready` only once the
  /// computer's link is live and its roster lists the chat in the tabs'
  /// project; every other answer goes back to the launch's page, which says
  /// why and offers the way on. A bare route would look the chat up on the
  /// tab's machine and show "Session unavailable", so this never opens one.
  /// `wake`: the person tapped Wake.
  @discardableResult
  func openLaunchedCloudChat(_ chatId: String, fromLaunch launchId: String, wake: Bool = false) async -> CloudLaunchConnectOutcome {
    func listedRow() -> TerminalSessionSummary? {
      mergedSessions.first { $0.id == chatId }
    }
    // The open waits on the computer and the roster. If the person left the
    // launch's page meanwhile, the chat must not pull them back to it.
    let launchRouteId = workCloudLaunchRouteSessionId(launchId)
    func launchPageShows() -> Bool {
      openRoute?.sessionId == launchRouteId && (duoLayout.isWide || cloudLaunchPageOpen)
    }
    func open(_ row: TerminalSessionSummary) {
      // In place of the new-chat page or the launch's page, as `showNewChatRoute` does.
      duoComposeRoute = nil
      openSession(row, replacesPages: true)
    }
    if !wake, let row = listedRow() {
      open(row)
      return .ready
    }
    let outcome = await cloudLaunches.connectComputer(launchId, wake: wake, using: syncService)
    guard outcome == .ready else { return outcome }
    if Task.isCancelled || !launchPageShows() { return .cancelled }
    // The gate read the chat from its computer's roster. Open that chat, not
    // a row of this screen's list: the list builds other computers' rows only
    // while it is on screen, and this page covers it. The chat's own machine
    // is registered first, as its chat screen does, so the open routes there.
    if let found = syncService.listedRemoteChat(sessionId: chatId) {
      syncService.setRemoteMachineChatScope(
        sessionId: chatId,
        machineKey: found.repo.machineKey,
        projectId: found.repo.projectId,
        projectRootPath: found.repo.rootPath
      )
      open(workRemoteChatRow(found.chat, in: found.repo))
      return .ready
    }
    // A computer the person workspace: the chat is in its open project.
    if let local = syncService.localSession(id: chatId) {
      open(local)
      return .ready
    }
    return .notListed
  }

  /// Opens the page of a chat still starting on ADE Cloud: pushed on a phone,
  /// in the detail column on a wide display.
  func openCloudLaunch(_ launchId: String) {
    let route = WorkSessionRoute(sessionId: workCloudLaunchRouteSessionId(launchId))
    openRoute = route
    if duoLayout.isWide {
      if duoPane.isOpen { duoPane.close() }
      duoComposeRoute = nil
      if duoViewMode == .board { duoViewModeRaw = DuoWorkViewMode.list.rawValue }
    } else {
      path = NavigationPath([route])
      cloudLaunchPageOpen = true
    }
  }

  /// The new-chat screen's handover: a pushed chat on every phone, the detail
  /// column's chat on a wide display.
  private func showNewChatRoute(_ route: WorkSessionRoute) async {
    await Task.yield()
    cloudLaunchPageOpen = false
    openRoute = route
    if duoLayout.isWide {
      // The compose page becomes the chat, in place, beside the list.
      path = NavigationPath()
      duoComposeRoute = nil
      if duoViewMode == .board { duoViewModeRaw = DuoWorkViewMode.list.rawValue }
    } else {
      path = NavigationPath([route])
    }
  }

  private func workLoadFailure(
    title: String, message: String, technicalDetail: String? = nil, retry: @escaping () -> Void
  ) -> some View {
    ADEEmptyStateView(
      symbol: "exclamationmark.triangle.fill",
      title: title,
      message: message,
      tint: ADEColor.danger,
      centered: true
    ) {
      if let technicalDetail {
        ADETechnicalDetailsFold(text: technicalDetail)
      }
      Button(action: retry) { Text("Retry").frame(minHeight: 44) }
        .buttonStyle(ADEKitButtonStyle(prominent: true))
    }
    .listRowInsets(EdgeInsets(top: 4, leading: 16, bottom: 8, trailing: 16))
    .listRowBackground(Color.clear)
    .listRowSeparator(.hidden)
  }

  // The list and what surrounds it, from the inside out. Each function is the
  // body of its own part: see `WorkRootListRowsPart`.

  fileprivate func workListRows(duoColumn: Bool) -> some View {
    let _ = bookkeeping.rowCapabilities.startPass()
    let launches = listedCloudLaunchEntries
    let listEmpty = displaySessions.isEmpty && launches.isEmpty
    // Only with no rows: with rows it is in the header (`workHeaderNotice`).
    let hydrationNotice = listEmpty ? workHydrationNotice(listEmpty: true) : nil
    let withoutRows = listEmpty ? listWithoutRows : .empty
    let notePlaces = workComputerNotePlaces()
    return List {
        if withoutRows == .loading {
          ForEach(0..<3, id: \.self) { _ in
            ADECardSkeleton(rows: 3)
              .listRowInsets(EdgeInsets(top: 4, leading: 16, bottom: 4, trailing: 16))
              .listRowBackground(Color.clear)
              .listRowSeparator(.hidden)
          }
        } else if withoutRows == .empty {
          // Per-screen hydration banners are suppressed when the host is
          // unreachable; the root toolbar connection button is the single
          // source of truth for connection state. Genuine mid-sync failures
          // while connected still show below via `errorMessage`.
          if let hydrationNotice {
            workLoadFailure(
              title: hydrationNotice.title,
              message: "Try again or check the connection to your machine in Settings.",
              technicalDetail: hydrationNotice.technicalDetail
            ) { Task { await reload(refreshRemote: true) } }
          }
          // Search and the filter button live in the header; the open panel
          // floats over the list (below), so it opens wherever the list is
          // scrolled. Only the Clear affordance for active filters sits here. It
          // comes with the filter itself, under the panel, so closing the panel
          // moves no row; the search field has its own.
          if workActiveFilterCount > 0 {
            workFiltersClearRow
              .listRowInsets(EdgeInsets(top: 4, leading: 16, bottom: 8, trailing: 16))
              .listRowBackground(Color.clear)
              .listRowSeparator(.hidden)
          }

          // Chats starting on ADE Cloud for this project, from this phone or
          // another device: one launch row each, as a chat starting in a new
          // lane lists, until the chat's own row lists.
          ForEach(launches) { entry in
            WorkCloudLaunchRow(
              entry: entry,
              duoRow: duoLayout.isWide,
              selected: duoLayout.isWide && openRoute?.sessionId == workCloudLaunchRouteSessionId(entry.launchId)
            ) {
              ADEHaptics.light()
              openCloudLaunch(entry.launchId)
            }
            .workRowHairline(true)
            .id(workCloudLaunchRouteSessionId(entry.launchId))
            .listRowInsets(workGroupedRowInsets)
            .listRowBackground(Color.clear)
            .listRowSeparator(.hidden)
          }

          if listEmpty { workReadFailures }

          if listEmpty && hydrationNotice == nil && !cloudReadFailed && workLoadError == nil {
            workEmptyChats
            .listRowInsets(EdgeInsets(top: 24, leading: 16, bottom: 16, trailing: 16))
            .listRowBackground(Color.clear)
            .listRowSeparator(.hidden)
          } else if !listEmpty {
            if !activeLeadSessions.isEmpty {
              WorkLeadsShelf(
                leads: activeLeadSessions,
                chatSummaries: effectiveChatSummaries,
                subagentMarkByParentId: sessionPresentation.subagentMarkByParentId,
                selectedSessionId: duoLayout.isWide ? openRoute?.sessionId : nil,
                duoCompact: duoColumn,
                onOpen: { openSession($0) },
                menuRow: leadMenuRow
              )
              .listRowInsets(EdgeInsets(top: 0, leading: 0, bottom: 0, trailing: 0))
              .listRowBackground(Color.clear)
              .listRowSeparator(.hidden)
            }
            ForEach(activeWorkStreamGroups) { bucket in
              workStreamGroupSection(bucket, notePlaces: notePlaces)
            }
            ForEach(visibleSessionGroups, id: \.listId) { group in
              workSessionGroupSection(group, notePlaces: notePlaces)
            }
          }
          if selectedStatus != .archived,
             inputs.activeProjectId != nil || inputs.accountScopeProjectId != nil,
             hasAnyMoreOlderWorkSessions,
             hasMoreBeyondSettledShelf || !visibleSessionGroups.contains(where: { $0.id == workSettledSectionId }) {
            workLoadMoreSessionsRow(allHistory: hasMoreBeyondSettledShelf)
          }
          // A deleted chat is not archived: one quiet way to where it is.
          if selectedStatus == .archived, inputs.activeProjectId != nil {
            WorkRecentlyDeletedChatsLink {
              syncService.presentDeletedArchived(.recentlyDeleted, filter: .chats)
            }
            .listRowInsets(EdgeInsets(top: 6, leading: 16, bottom: 6, trailing: 16))
            .listRowBackground(Color.clear)
            .listRowSeparator(.hidden)
            .task(id: "\(inputs.activeProjectId ?? "")|\(inputs.isLive)") {
              await syncService.loadArchivedWorkSessions()
            }
          }
        }
      }
      .listStyle(.plain)
      .onScrollPhaseChange { _, phase in
        bookkeeping.listIsMoving = phase != .idle
        guard phase == .idle else { return }
        noteListPlace()
        guard bookkeeping.heldPresentation != nil else { return }
        // On the next turn: moving rows lays the list out, which a view update
        // must not do.
        Task { @MainActor in showHeldPresentation() }
      }
      // The models of the rows can arrive long after the list came to rest.
      .onReceive(NotificationCenter.default.publisher(for: UIApplication.willResignActiveNotification)) { _ in
        guard isWorkRootActive, !bookkeeping.listIsMoving else { return }
        noteListPlace()
      }
      .onAppear {
        // A fold replaces a list that was still moving with one at rest.
        guard bookkeeping.listIsMoving else { return }
        bookkeeping.listIsMoving = false
        Task { @MainActor in showHeldPresentation() }
      }
      .listSectionSpacing(.custom(Self.workGroupSectionSpacing))
      // Rows size themselves; the 44pt default floor turned the one-line
      // subagent/shell marks row into a 44pt band floating between chats.
      .environment(\.defaultMinListRowHeight, 1)
      .scrollContentBackground(.hidden)
      .scrollIndicators(.hidden)
      .scrollDismissesKeyboard(.interactively)
      .contentMargins(.bottom, workRootBottomTabBarScrollMargin, for: .scrollContent)
      // The header sits in a safe-area inset directly above; the list's own
      // top margin would double the gap under it.
      .contentMargins(.top, 0, for: .scrollContent)
      // A regular-width list may add its own readable-width side margins; the
      // sessions column is narrow and its rows carry their own insets, so it
      // takes the column's whole width.
      .contentMargins(.horizontal, duoColumn ? 0 : nil, for: .scrollContent)
      .workListTrailingColumnMargin(enabled: !duoColumn, rowInset: 16)
      // Flat, not the atmospheric crown: the header above and the pinned lane
      // and group headers are opaque `pageBackground`, and a tinted canvas
      // showed beside them as a seam (under the outer display's rail most).
      .adeScreenBackground()
      .adeNavigationGlass()
  }

  fileprivate func workListChromeContainer(duoColumn: Bool) -> some View {
    // The filter panel drops from under the header (search and its filter
    // chip), not over it: on the rows, whose safe area the header insets.
    let rowsWithFilters = WorkRootListRowsPart(screen: { self }, duoColumn: duoColumn)
      // A failed wake of an ADE Cloud computer (a CLI row opened from here)
      // says so at the top, over the rows: it answers a tap, and the rows stay
      // where that tap left them. A wake in progress shows only inside its chat.
      .overlay(alignment: .top) {
        // A chat beside the list (the wide split) shows its own computer's
        // wake; the list does not say it twice.
        if !splitChatShowsWakeStatus, let key = inputs.cloudWakeFailureKey, let message = inputs.cloudWakeFailureMessage {
          CloudComputerWakeStatusLine(
            failure: (key, message),
            onDismissFailure: { SyncService.shared?.clearCloudWakeFailure(fleetKey: $0) }
          )
          .background(ADEColor.pageBackground)
          .transition(.opacity)
        }
      }
      .overlay(alignment: .top) {
        if filterPanelOpen {
          ZStack(alignment: .top) {
            // Tapping outside the panel closes it, like a desktop dropdown.
            Color.black.opacity(0.001)
              .ignoresSafeArea()
              .onTapGesture {
                withAnimation(reduceMotion ? nil : .snappy(duration: 0.18)) { filterPanelOpen = false }
              }
            workFiltersSection
              .padding(.horizontal, 12)
              .padding(.top, 4)
          }
          .transition(.opacity.combined(with: .move(edge: .top)))
        }
      }
      .animation(reduceMotion ? nil : .snappy(duration: 0.18), value: filterPanelOpen)
    return workListChrome(rowsWithFilters, duoColumn: duoColumn)
      .safeAreaInset(edge: .bottom, spacing: 0) {
        if isSelecting {
          WorkSelectionActionBar(
            selectedCount: selectedSessionIds.count,
            runningCount: bulkSelectedRunningCount,
            deletableCount: bulkSelectedDeletableCount,
            archivableCount: bulkSelectedArchivableCount,
            restorableCount: bulkSelectedRestorableCount,
            busy: bulkBusy,
            onStopRuntime: { Task { await performBulkStopRuntime() } },
            onArchive: { Task { await performBulkArchive() } },
            onRestore: { Task { await performBulkRestore() } },
            onDelete: {
              confirmBulkDelete()
            },
            onExport: performBulkExport
          )
          .transition(.move(edge: .bottom).combined(with: .opacity))
        }
      }
      .refreshable {
        await refreshFromPullGesture()
      }
      .sensoryFeedback(.success, trigger: refreshFeedbackToken)
  }

  fileprivate func workListScope(duoColumn: Bool) -> some View {
    WorkRootListChromePart(screen: { self }, duoColumn: duoColumn)
      .modifier(WorkSearchOutputRevisionModifier(
        publisher: syncService.terminalBufferRevisionPublisher,
        isSearching: workSearchIsActive,
        cover: cover,
        revision: $searchOutputRevision
      ))
      .modifier(WorkViewStateScopeModifier(
        filterPanelOpen: filterPanelOpen,
        signature: currentWorkViewState,
        checkoutsKnownOn: inputs.checkoutsKnownOn,
        autoExpandFilterKey: workAutoExpandFilterKey,
        applyScope: { applyWorkViewStateScope() },
        onCheckoutsKnown: rekeyWorkViewState,
        onFiltersOpened: restoreWorkViewStateAfterDeeplink,
        onAutoExpandFilterKeyChanged: { nextKey in
          transientAutoExpand.sync(filterKey: nextKey)
        },
        persist: persistWorkViewState
      ))
  }

  fileprivate func workListTasks(proxy: ScrollViewProxy, duoColumn: Bool) -> some View {
    WorkRootListScopePart(screen: { self }, duoColumn: duoColumn)
      // Keep both integration entry points honest when the active project or
      // paired host changes. Cursor is stricter than Linear here: its toolbar
      // button is rendered only after this host-owned credential probe passes.
      .workTabTask(id: workIntegrationsTaskKey) { key in
        guard key != nil else { return }
        await refreshWorkIntegrations()
      }
      // A resuming machine can look live in the list. Observe the actual
      // connection here so the read starts when the socket is ready.
      .workTabTask(synced: { parentReads }, cover: cover) { reads in
        guard let reads else { return }
        await loadMissingParents(reads)
      }
      // Page in older remote-machine roster chats only on demand when the user
      // actually searches (bounded to one page per machine instead of `all: true`).
      .task(id: workRemoteSearchPageTaskKey) {
        await loadOlderRemoteChatsForSearch()
      }
      // Cold-launching straight into Work can display Scout-started rows before
      // the Scouts tab or cloud refresh has populated `BotsStore.shared`.
      .task(id: hasVisibleScoutParentRow) {
        guard hasVisibleScoutParentRow, !BotsStore.shared.loaded, !BotsStore.shared.loading else { return }
        await BotsStore.shared.loadOnce()
      }
      .workTabTask(synced: { syncService.workProjectionRevision }, cover: cover) { key in
        guard let revision = key else { return }
        guard lastWorkProjectionReloadRevision != revision || sessions.isEmpty || awaitsFirstSummaries else { return }
        let now = Date()
        if !sessions.isEmpty {
          let elapsed = now.timeIntervalSince(lastWorkLocalProjectionReload)
          let minimumProjectionReloadInterval = syncService.prefersReducedSyncLoad ? 1.2 : 0.75
          if elapsed < minimumProjectionReloadInterval {
            try? await Task.sleep(for: .milliseconds(max(1, Int((minimumProjectionReloadInterval - elapsed) * 1_000))))
            guard !Task.isCancelled, workProjectionReloadKey == revision else { return }
          }
        }
        lastWorkLocalProjectionReload = Date()
        await reloadFromPersistedProjection()
        guard !Task.isCancelled, workProjectionReloadKey == revision else { return }
        lastWorkProjectionReloadRevision = revision
      }
      // Models and summaries are the computer's answer. A launch reads the saved
      // rows before its link is up, and no row need change once it is.
      .onChange(of: inputs.linkIsUp) { _, up in
        guard up, isWorkRootActive, awaitsFirstSummaries else { return }
        Task { await reloadFromPersistedProjection() }
      }
      .workTabTask(id: sessionPresentationTaskKey, cover: cover) { key in
        guard key != nil else {
          sessionPresentationRebuildTask?.cancel()
          sessionPresentationRebuildTask = nil
          // Nothing is rendering the groups, so nothing needs waking.
          cancelSnoozeRegroupRefresh()
          return
        }
        scheduleSessionPresentationRebuild()
        await hydrateSearchOutputBuffersIfNeeded()
      }
      .task(id: workLaneNavigationRequestKey) {
        guard start.tabIsActive, workLaneNavigationRequestKey != nil else { return }
        await handleRequestedWorkLaneNavigation(proxy: proxy)
      }
      .onAppear {
        guard start.tabIsActive else { return }
        // Opening Work (a tab switch or a project open) checks the connection
        // the way Settings used to by accident; it never blocks the list.
        syncService.recoverConnectionsIfStale(reason: "work.appear")
        if inputs.workLaneNavigationRequestId != nil {
          Task { await handleRequestedWorkLaneNavigation(proxy: proxy) }
        }
      }
      .onWorkTabChange(of: true) { active in
        guard active != nil else { return }
        syncService.recoverConnectionsIfStale(reason: "work.appear")
        if syncService.requestedWorkLaneNavigation != nil {
          Task { await handleRequestedWorkLaneNavigation(proxy: proxy) }
        }
      }
      .onChange(of: inputs.workLaneNavigationRequestId) { _, requestId in
        guard start.tabIsActive, requestId != nil else { return }
        Task { await handleRequestedWorkLaneNavigation(proxy: proxy) }
      }
      // The transcript draws lane and chat chips from these lists, so a lane
      // id an agent prints shows the lane's name, colour and live state.
      .onChange(of: entityDirectoryInputsRevision, initial: true) { _, _ in
        WorkThreadEntityDirectory.shared.record(lanes: lanes, sessions: sessions)
      }
      .navigationDestination(for: WorkSessionRoute.self) { route in
        sessionDestinationView(route, inColumn: false)
      }
      .navigationDestination(for: WorkNewChatRoute.self) { route in
        newChatDestination(route)
      }
  }

  fileprivate func workListAlerts(proxy: ScrollViewProxy, duoColumn: Bool) -> some View {
    WorkRootListTasksPart(screen: { self }, proxy: proxy, duoColumn: duoColumn)
      // The export file holds chat titles and summaries: it goes once the
      // share sheet has handed it on.
      .sheet(item: $bulkExportShare, onDismiss: { SyncService.removeSessionExports() }) { share in
        WorkActivityViewController(items: share.items)
      }
      .alert("Delete \(bulkDeleteTargets.count) session\(bulkDeleteTargets.count == 1 ? "" : "s")?",
             isPresented: $bulkDeleteConfirmPresented) {
        Button("Cancel", role: .cancel) {}
        Button("Delete", role: .destructive) {
          Task { await performBulkDelete() }
        }
      } message: {
        let chatIds = Set(bulkDeleteTargets.map(\.id))
        let borrowed = syncService.cloudBorrowedInstances(deletingChats: chatIds)
        Text(cloudPrependingBorrowedDelete(
          borrowed,
          subject: chatIds.count == 1 ? .chat : .chats,
          to: bulkDeleteMessage
        ))
      }
      .alert("Action failed",
             isPresented: Binding(
               get: { actionErrorMessage != nil },
               set: { if !$0 { actionErrorMessage = nil } }
             ),
             presenting: actionErrorMessage) { _ in
        Button("OK", role: .cancel) { actionErrorMessage = nil }
      } message: { message in
        Text(message)
      }
      .alert("Rename session", isPresented: renamePresentedBinding) {
        TextField("Title", text: $renameText)
        Button("Cancel", role: .cancel) {
          renameTarget = nil
        }
        Button("Save") {
          let target = renameTarget
          let title = renameText
          Task { await submitRename(target: target, title: title) }
        }
      }
      .alert("Stop runtime?", isPresented: stopRuntimePresentedBinding, presenting: stopRuntimeTarget) { session in
        Button("Cancel", role: .cancel) {
          stopRuntimeTarget = nil
        }
        Button("Stop", role: .destructive) {
          Task { await stopRuntime(session) }
        }
      } message: { _ in
        Text("\(Brand.name) will stop the running process. The saved session stays available unless you delete it.")
      }
  }

  /// The list's chrome. The phone keeps its one-row header floating over the
  /// list; the Duo's sessions column is a native navigation bar with the title,
  /// search and the toolbar.
  @ViewBuilder
  private func workListChrome<Rows: View>(_ rows: Rows, duoColumn: Bool) -> some View {
    if duoColumn {
      // The phone's Work header, in two rows: ‹ project logo and "Work" with
      // the sidebar button at the right end; then search (filter inside it),
      // New chat and ⋯, the phone's own row.
      // Both rows are the column's own (not bar items), so the sidebar button
      // sits on the column's trailing margin, right above the ⋯. The bar
      // stays for selecting and for the held-upright page (tabs menu).
      let ownsHeader = !isSelecting && !duoListIsPage
      rows
        .navigationTitle(isSelecting ? "\(selectedSessionIds.count) selected" : "Work")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar(removing: isSelecting ? nil : .title)
        .toolbar(ownsHeader ? .hidden : .automatic, for: .navigationBar)
        .toolbar { duoSessionsToolbar }
        .safeAreaInset(edge: .top, spacing: 0) {
          if !isSelecting {
            VStack(spacing: 0) {
              if ownsHeader {
                duoSessionsTitleRow
              }
              duoSessionsSearchRow
              workAwayComputerLine
            }
            // One backing for both rows, up through the top edge (the title
            // row's bar padding and the safe area): rows that scroll past the
            // top go under the header, as under the phone's Work header,
            // and never draw through the title or the search field. A short
            // fade below it eases the rows in instead of a hard cut.
            .background {
              ADEColor.pageBackground
                .ignoresSafeArea(edges: [.top, .horizontal])
                .allowsHitTesting(false)
            }
            .overlay(alignment: .bottom) {
              LinearGradient(
                colors: [ADEColor.pageBackground, ADEColor.pageBackground.opacity(0)],
                startPoint: .top,
                endPoint: .bottom
              )
              .frame(height: 10)
              .offset(y: 10)
              .allowsHitTesting(false)
            }
          }
        }
    } else {
      // Every phone, the Duo's closed outer display included: the header's
      // own row (no buttons on the outer display's rail, which then keeps
      // its five tabs held landscape, and no bell: Activity is in ⋯).
      rows
        .navigationTitle("")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar(.hidden, for: .navigationBar)
        // From inside this stack: nothing here puts items in the bottom bar,
        // and the root's hide (on the tab, outside the stack) does not reach
        // it. The inner display's app tabs, left in it after a fold, showed on
        // the outer display as an empty glass capsule over the list's end.
        .toolbar(.hidden, for: .bottomBar)
        .safeAreaInset(edge: .top, spacing: 0) {
          // One row: project / back, title, search with the filter chip inside it,
          // then new chat and the overflow menu. No attention rollup lives here —
          // amber means "your move" and the per-row badge owns it; the Activity
          // drawer is one tap away in the overflow menu, which carries its dot.
          VStack(spacing: 0) {
            WorkRootHeader(
              projectIconDataUrl: inputs.projectIconDataUrl,
              searchText: searchTextBinding,
              filterOpen: $filterPanelOpen,
              activeFilterCount: workActiveFilterCount,
              canStartChat: canStartNewChat,
              showsLinear: inputs.showsLinear,
              showsCursorCloud: inputs.showsCursorCloud,
              showsGitHubIssues: inputs.showsGitHubIssues,
              showsCloud: inputs.showsCloud,
              selectionCount: isSelecting ? selectedSessionIds.count : nil,
              notice: workHeaderNotice,
              actions: workHeaderActions
            )
            workAwayComputerLine
          }
          // The header fades out at its foot, where this line begins.
          .background {
            if awayComputerLineTitle != nil {
              ADEColor.pageBackground
                .ignoresSafeArea(edges: [.top, .horizontal])
                .allowsHitTesting(false)
            }
          }
        }
    }
  }

  /// The session menu's handoff, cloud copy and pending sync sheets.
  fileprivate func workListHandoffSheets(proxy: ScrollViewProxy, duoColumn: Bool) -> some View {
    WorkRootListAlertsPart(screen: { self }, proxy: proxy, duoColumn: duoColumn)
      .sheet(item: $localHandoffSubject) { subject in
        WorkLocalHandoffSheet(subject: subject)
          .environmentObject(syncService)
      }
      .sheet(item: $autoHandoffSubject) { subject in
        WorkAutoHandoffSheet(
          subject: subject,
          lanes: lanes,
          onChanged: { rules in autoHandoffRuleIdsBySession[subject.sessionId] = rules.map(\.id) }
        )
        .environmentObject(syncService)
      }
      .sheet(item: $crossMachineHandoffTarget) { target in
        WorkCrossMachineHandoffSheet(target: target)
          .environmentObject(syncService)
      }
      .sheet(item: $cloudRestingMoveTarget) { target in
        WorkCloudRestingMoveSheet(
          target: target,
          onAwake: {
            // Up now: the usual move sheet, from the chat's live row.
            if let session = mergedSessions.first(where: { $0.id == target.sessionId }) {
              handleSessionHandoff(session, intent: .remote)
            }
          },
          onOpenChat: {
            if let session = mergedSessions.first(where: { $0.id == target.sessionId }) {
              openSession(session)
            }
          }
        )
      }
      .sheet(item: $cloudSessionCopyRow) { row in
        let key = syncService.cloudFleetKey(accountMachineKey: row.machineKey)
        CloudSessionCopyScreen(row: row, fleetKey: key, resolveLiveSession: {
          liveTerminalForCloudCopy(row, fleetKey: key)
        }, onOpenLiveSession: { session in
          guard cloudSessionCopyRow?.id == row.id else { return }
          cloudSessionCopyRow = nil
          // openSession also routes wide layouts through duoSelectSession.
          openSession(session)
        })
      }
      .sheet(item: $pendingSyncPromptTarget) { session in
        let commandId = workPendingChatCreationCommandId(session)
        let creation = syncService.pendingChatCreations.first(where: { $0.id == commandId })
        WorkPendingSyncPromptSheet(
          promptText: creation?.name ?? session.title,
          laneName: laneById[session.laneId]?.displayName
            ?? workSanitizedOrphanLaneLabel(session.laneName, fallback: session.laneId),
          provider: creation?.provider ?? session.toolType ?? "",
          model: creation?.model,
          queuedAt: creation?.queuedAt ?? session.startedAt,
          onDiscard: {
            syncService.cancelPendingChatCreation(id: commandId)
            pendingSyncPromptTarget = nil
          }
        )
      }
  }

  /// The session menu's alerts, the Workstream Group editor and confirmation,
  /// and the auto-handoff rule refresh.
  fileprivate func workListSessionMenu(proxy: ScrollViewProxy, duoColumn: Bool) -> some View {
    WorkRootListHandoffSheetsPart(screen: { self }, proxy: proxy, duoColumn: duoColumn)
      .alert("Set tag", isPresented: Binding(
        get: { tagTarget != nil },
        set: { if !$0 { tagTarget = nil } }
      )) {
        TextField("Tag (empty clears)", text: $tagText)
        Button("Cancel", role: .cancel) { tagTarget = nil }
        Button("Save") {
          let target = tagTarget
          let tag = tagText
          tagTarget = nil
          if let target { submitTag(target, tag: tag) }
        }
      } message: {
        Text("Tags the Claude session so you can find it in Claude's own session list.")
      }
      .alert(
        savedCopyDeleteTarget.map { isChatSession($0.session) ? "Delete this chat?" : "Delete this session?" } ?? "Delete this session?",
        isPresented: Binding(
          get: { savedCopyDeleteTarget != nil },
          set: { if !$0 { savedCopyDeleteTarget = nil } }
        ),
        presenting: savedCopyDeleteTarget
      ) { target in
        Button("Cancel", role: .cancel) { savedCopyDeleteTarget = nil }
        Button("Delete", role: .destructive) {
          savedCopyDeleteTarget = nil
          deleteSavedCopy(target)
        }
      } message: { target in
        let session = target.session
        let borrowed = syncService.cloudBorrowedInstances(deletingChats: [session.id])
        let base = syncService.cloudSessionRest(session.id) == .deleted
          ? "Its computer was deleted, so this can't be undone."
          : ""
        Text(cloudPrependingBorrowedDelete(borrowed, subject: isChatSession(session) ? .chat : .session, to: base))
      }
      .alert("Stop the turn and restart?", isPresented: Binding(
        get: { restartStopTurnTarget != nil },
        set: { if !$0 { restartStopTurnTarget = nil } }
      ), presenting: restartStopTurnTarget) { session in
        Button("Cancel", role: .cancel) { restartStopTurnTarget = nil }
        Button("Stop and restart", role: .destructive) {
          restartStopTurnTarget = nil
          restartAgentSession(session, stopFirst: true)
        }
      } message: { _ in
        Text("The agent is mid-turn. Restarting stops this turn and any background jobs it started. The conversation is kept.")
      }
      .sheet(item: $workGroupEditorTarget) { target in
        WorkStreamGroupEditorSheet(
          target: target,
          memberLabels: workGroupMemberLabels(target)
        ) { group in
          saveWorkGroupEditor(target, group: group)
        }
      }
      .alert(
        workGroupDissolveTarget.map { "Dissolve “\($0.group.name)”?" } ?? "Dissolve this group?",
        isPresented: Binding(
          get: { workGroupDissolveTarget != nil },
          set: { if !$0 { workGroupDissolveTarget = nil } }
        )
      ) {
        if let target = workGroupDissolveTarget {
          Button("Dissolve group", role: .destructive) {
            workGroupDissolveTarget = nil
            dissolveWorkGroup(target)
          }
        }
        Button("Cancel", role: .cancel) { workGroupDissolveTarget = nil }
      } message: {
        Text("Its chats stay exactly where they are, in their lanes, and become ungrouped.")
      }
      .alert("Couldn't change the group", isPresented: Binding(
        get: { workGroupErrorMessage != nil },
        set: { if !$0 { workGroupErrorMessage = nil } }
      )) {
        Button("OK", role: .cancel) { workGroupErrorMessage = nil }
      } message: {
        Text(workGroupErrorMessage ?? "")
      }
      .modifier(leadPresentations)
      .modifier(WorkMenuQuestions(question: $menuQuestion, onSetEmoji: setLaneEmoji) {
        await reload(refreshRemote: true)
      })
      // Once per project (and when the host starts advertising the rules): the
      // menu only needs "does this chat have rules", and the editor re-reads.
      .workTabTask(id: "\(inputs.autoHandoffAvailable)|\(inputs.activeProjectId ?? "")|\(sessions.count)") { key in
        guard key != nil else { return }
        await refreshAutoHandoffRuleIds()
      }
  }

  /// A quiet lane is collapsed unless explicitly expanded; every other section
  /// is expanded unless explicitly collapsed.
  ///
  /// A headerless lane is never collapsed: there is no header to collapse it
  /// with, so a collapsed one would be a row the user could not get back.
  private func workGroupIsCollapsed(_ group: WorkSessionGroup) -> Bool {
    if group.isHeaderless { return false }
    if let transient = transientAutoExpand.isCollapsed(group.id, filterKey: workAutoExpandFilterKey) {
      return transient
    }
    return group.isQuiet
      ? !collapsedSectionIds.contains(group.quietOpenSectionId)
      : collapsedSectionIds.contains(group.id)
  }

  private func workStreamGroupTransientKey(_ bucket: WorkStreamGroupBucket) -> String {
    "work-group:\(workCollapseMarkerKey(bucket.canonicalKey))"
  }

  /// Workstream Groups use the same inverted marker for a fully quiet group:
  /// quiet groups start folded, and only an explicit open is recorded. A group
  /// with live work follows the lane rule (open unless explicitly closed).
  private func workStreamGroupIsCollapsed(_ bucket: WorkStreamGroupBucket) -> Bool {
    if let transient = transientAutoExpand.isCollapsed(
      workStreamGroupTransientKey(bucket),
      filterKey: workAutoExpandFilterKey
    ) {
      return transient
    }
    return bucket.isCollapsed(markers: collapsedSectionIds)
  }

  private func toggleWorkStreamGroupCollapsed(_ bucket: WorkStreamGroupBucket) {
    let filterKey = workAutoExpandFilterKey
    withAnimation(ADEMotion.quick(reduceMotion: reduceMotion)) {
      if !filterKey.isEmpty {
        transientAutoExpand.toggle(workStreamGroupTransientKey(bucket), filterKey: filterKey)
      } else {
        toggleCollapsed(bucket.collapseMarker)
      }
    }
  }

  /// Top-level rows of a group, in display order. Child shells are rendered by
  /// their parent row, so they are filtered out here.
  private func workTopLevelSessions(in group: WorkSessionGroup) -> [TerminalSessionSummary] {
    group.sessions.filter { sessionPresentation.topLevelDisplaySessionIds.contains($0.id) }
  }

  /// Gutter the lane/group accent rail occupies: the rail is centered at x = 9pt
  /// (directly under the section header's 10pt disclosure chevron at x = 4..14),
  /// and the 18pt gutter plus the row card's own 4pt horizontal padding (or 12pt
  /// gutter + 10pt card padding on a wide Duo/iPad sessions column row) starts
  /// grouped row text at x = 22pt — directly under the header's title
  /// (4 + 10 + `workSectionHeaderTitleSpacing` 8 = 22pt). Change one of these
  /// and the header and its rows stop sharing a left edge.
  static let workLaneRailGutter: CGFloat = 18
  static let workLaneWideRailGutter: CGFloat = 12
  static let workSectionHeaderTitleSpacing: CGFloat = 8

  /// Side insets of every grouped cell (section headers, rows, drawers). A
  /// phone keeps the platform's 16pt margins. The Duo/iPad sessions column is a
  /// sidebar: its rows run to within a few points of the column's edge, so the
  /// selected row reaches the divider instead of stopping 16pt short of it,
  /// and the leading side tightens to match.
  var workGroupedRowInsets: EdgeInsets {
    duoLayout.isWide
      ? EdgeInsets(top: 0, leading: 10, bottom: 0, trailing: 6)
      : EdgeInsets(top: 0, leading: 16, bottom: 0, trailing: 16)
  }

  /// A compact row keeps the phone gutter in a wide column: its card pads 4pt.
  static func workRailGutter(wide: Bool, compact: Bool) -> CGFloat {
    wide && !compact ? workLaneWideRailGutter : workLaneRailGutter
  }

  private func workEffectiveRailGutter(compact: Bool) -> CGFloat {
    Self.workRailGutter(wide: duoLayout.isWide, compact: compact)
  }

  /// Horizontal center of the section header's disclosure chevron (4pt leading
  /// padding + half of the 10pt chevron frame), which the vertical accent rail
  /// aligns to so chevron and rail read as one axis.
  static let workLaneRailCenterX: CGFloat = 9

  /// Visual opacity for lane and Workstream Group vertical rails: soft enough
  /// not to read as a table border while still carrying the group's hue.
  static let workLaneRailOpacity: Double = 0.3

  /// One deliberate gap between adjacent lane/status sections. Card-to-card
  /// breathing room stays inside each row; this value owns only the transition
  /// between groups, including a headerless singleton and the next grouped lane.
  private static let workGroupSectionSpacing: CGFloat = 16

  /// Absolute leading indent of a nested child-shell block, measured from the
  /// list's own 16pt margin. Held constant whether or not a lane rail is present
  /// so a nested shell never reads as double-indented under the rail.
  private static let workChildShellIndent: CGFloat = 39

  /// The `Lane ▸` submenu's wiring. Every entry is a command the Lanes tab
  /// already sends, so the two surfaces cannot disagree about what a lane action
  /// does. The two flags are per-command capability gates: a host that does not
  /// advertise `lanes.updateAppearance` or `lanes.rename` shows no colour or
  /// manage row at all rather than one that fails on tap.
  var workLaneMenuActions: WorkSessionLaneMenuActions {
    WorkSessionLaneMenuActions(
      colorAvailable: inputs.laneColorAvailable,
      manageAvailable: inputs.laneManageAvailable,
      isColorAvailable: { [syncService] lane in
        syncService.canInvokeRemoteAction("lanes.updateAppearance", targetProjectId: nil, laneId: lane.id)
      },
      isManageAvailable: { [syncService] lane in
        syncService.canInvokeRemoteAction("lanes.rename", targetProjectId: nil, laneId: lane.id)
      },
      restsOnCloud: { [syncService] lane in laneRestsOnCloud(lane.id, sync: syncService) },
      hasCloudComputer: { [syncService] lane in cloudLaneComputer(lane.id, sync: syncService) != nil },
      canRenameBranch: { [syncService] lane in syncService.canRenameBranch(of: lane) },
      shareTarget: { [syncService] lane in syncService.laneShareMenuTarget(for: lane) },
      onOpenInLanes: { openInLanes($0.id) },
      onStartChat: startChatInLane,
      onToggleWorkPin: toggleWorkPin,
      isWorkPinned: { workPinnedLaneIds.contains($0.id) },
      pullRequest: { lane in pullRequests.first { $0.laneId == lane.id } },
      onSetColor: setLaneColor,
      onSetEmoji: setLaneEmoji,
      onAskEmoji: { menuQuestion = .emoji($0) },
      onRenameBranch: { lane in Task { menuQuestion = await LaneBranchRenaming.ask(lane, sync: syncService) } },
      onManage: manageLane,
      onWakeComputer: wakeLaneComputer
    )
  }

  /// The first place that shows an away computer carries its one note: a lane's
  /// header, or a row where no header names the lane.
  private func workComputerNotePlaces() -> WorkComputerNotePlaces {
    var places = WorkComputerNotePlaces()
    var unnamed = Set(inputs.awayMachines.keys)
    guard !unnamed.isEmpty else { return places }
    func isFirst(_ laneId: String) -> Bool {
      guard let machineKey = workParseRemoteLaneId(laneId)?.machineKey else { return false }
      return unnamed.remove(machineKey) != nil
    }
    func isFirstRow(_ session: TerminalSessionSummary) -> Bool {
      !workIsPendingChatCreationSession(session) && isFirst(session.laneId)
    }
    func visitBuckets(_ buckets: [WorkStreamGroupBucket]) {
      for bucket in buckets where !unnamed.isEmpty && !workStreamGroupIsCollapsed(bucket) {
        for item in workStreamGroupItems(bucket) where !unnamed.isEmpty {
          if case .row(let session, _, _, _) = item, isFirstRow(session) {
            places.rows.insert(session.id)
          }
        }
      }
    }
    visitBuckets(activeWorkStreamGroups)
    for group in visibleSessionGroups where !unnamed.isEmpty {
      let shelfBuckets = workStreamGroups(inShelfSection: group.id)
      if !shelfBuckets.isEmpty && !workGroupIsCollapsed(group) {
        visitBuckets(shelfBuckets)
      }
      if group.id == workWorkingSectionId { continue }
      if let laneId = group.laneId, !group.isHeaderless {
        if isFirst(laneId) { places.headers.insert(group.listId) }
      } else if !workGroupIsCollapsed(group) {
        for session in workTopLevelSessions(in: group) where isFirstRow(session) {
          places.rows.insert(session.id)
        }
      }
    }
    return places
  }

  /// The same on the board, whose cards all name their lane.
  private func firstRowsOfAwayComputers(_ rows: [TerminalSessionSummary]) -> Set<String> {
    var unnamed = Set(inputs.awayMachines.keys)
    var first: Set<String> = []
    for row in rows where !unnamed.isEmpty && !workIsPendingChatCreationSession(row) {
      guard let machineKey = workParseRemoteLaneId(row.laneId)?.machineKey else { continue }
      if unnamed.remove(machineKey) != nil { first.insert(row.id) }
    }
    return first
  }

  /// What a lane's computer lets its header or its rows show and do.
  /// `readsNow`: for a chat's ⋯, which outlives what the list was drawn with.
  private func workRowComputer(
    laneId: String,
    carriesNote: Bool,
    namesLane: Bool,
    readsNow: Bool = false
  ) -> WorkRowComputer {
    let facts = inputs.cloudRowFacts
    guard readsNow || !inputs.awayMachines.isEmpty || facts != WorkCloudRowFacts() else {
      return WorkRowComputer()
    }
    let machineKey = workParseRemoteLaneId(laneId)?.machineKey
    var away: WorkAwayMachine?
    if let machineKey {
      away = readsNow
        ? syncService.machineFleet?.machine(for: machineKey).flatMap { WorkAwayMachine($0) }
        : inputs.awayMachines[machineKey]
    }
    let factsKey = machineKey ?? workOpenCheckoutFilterId
    let linkNote = carriesNote ? away?.note : nil
    let laneNote = namesLane ? facts.notes[laneId] ?? facts.notes[factsKey] : nil
    return WorkRowComputer(
      isAway: away != nil,
      blockedLine: away?.blockedLine,
      note: linkNote ?? laneNote,
      statusWord: facts.words[laneId] ?? facts.words[factsKey],
      hint: away?.hint
    )
  }

  /// Unified Working / Snoozed / Settled shelf rendering: keeps one stable
  /// `@ViewBuilder` shape whether or not the shelf currently holds Workstream
  /// Groups so quiet groups appearing/disappearing never swap branch identity.
  /// Workstream Groups always render ahead of ungrouped rows, matching desktop.
  @ViewBuilder
  private func workShelfSection(
    _ group: WorkSessionGroup,
    notePlaces: WorkComputerNotePlaces
  ) -> some View {
    let collapsed = workGroupIsCollapsed(group)
    let shelfBuckets = workStreamGroups(inShelfSection: group.id)
    let rows = collapsed ? [] : workTopLevelSessions(in: group)
    let showsOlderSettled = !collapsed
      && group.id == workSettledSectionId
      && hasAnyMoreOlderWorkSessions
      && !hasMoreBeyondSettledShelf
    Section {
      if !collapsed && shelfBuckets.isEmpty {
        workShelfUngroupedRows(
          rows,
          showsOlderSettled: showsOlderSettled,
          notePlaces: notePlaces
        )
      }
    } header: {
      workSidebarSectionHeaderView(
        group,
        collapsed: collapsed,
        isLaneDeleting: false,
        computer: WorkRowComputer()
      )
    }
    .id(group.listId)

    if !collapsed && !shelfBuckets.isEmpty {
      ForEach(shelfBuckets) { bucket in
        workStreamGroupSection(bucket, notePlaces: notePlaces)
      }
      if !rows.isEmpty {
        Section {
          workShelfUngroupedRows(
            rows,
            showsOlderSettled: showsOlderSettled,
            notePlaces: notePlaces
          )
        } header: {
          WorkShelfUngroupedHeader(count: rows.count, wide: duoLayout.isWide)
            .listRowBackground(ADEColor.pageBackground)
            .listRowSeparator(.hidden)
            .listRowInsets(workGroupedRowInsets)
        }
        .id("\(group.listId):ungrouped")
      } else if showsOlderSettled {
        Section {
          workLoadMoreSessionsRow(allHistory: false)
        }
        .id("\(group.listId):older")
      }
    }
  }

  @ViewBuilder
  private func workShelfUngroupedRows(
    _ rows: [TerminalSessionSummary],
    showsOlderSettled: Bool,
    notePlaces: WorkComputerNotePlaces
  ) -> some View {
    ForEach(workListCells(rows)) { cell in
      workListCellView(
        cell,
        firstRowId: rows.first?.id,
        lastRowId: rows.last?.id,
        compact: false,
        showsLaneIdentity: true,
        railColor: nil,
        notePlaces: notePlaces
      )
    }
    if showsOlderSettled {
      workLoadMoreSessionsRow(allHistory: false)
    }
  }

  private func workSidebarSectionHeaderView(
    _ group: WorkSessionGroup,
    collapsed: Bool,
    isLaneDeleting: Bool,
    computer: WorkRowComputer
  ) -> some View {
    WorkSidebarSectionHeader(
      group: group,
      collapsed: collapsed,
      onToggle: {
        let filterKey = workAutoExpandFilterKey
        withAnimation(ADEMotion.quick(reduceMotion: reduceMotion)) {
          if !filterKey.isEmpty {
            transientAutoExpand.toggle(group.id, filterKey: filterKey)
          } else {
            toggleCollapsed(group.isQuiet ? group.quietOpenSectionId : group.id)
          }
        }
      },
      pullRequest: group.isOrphaned ? nil : group.laneId.flatMap { lanePrTagsByLaneId[$0] },
      onOpenPullRequest: { tag in
        openLanePullRequest(tag: tag, laneId: group.laneId)
      },
      onRefreshOrphanedSessions: group.isOrphaned
        ? { Task { await refreshFromPullGesture() } }
        : nil,
      // Lane-scoped git state belongs to the lane, so it is stated once here
      // rather than repeated on every row beneath. Orphaned sections have no
      // lane record to read it from.
      laneStatus: group.isOrphaned ? nil : group.laneId.flatMap { laneById[$0]?.status },
      // An archived lane keeps its chats but offers no lane actions.
      lane: group.isOrphaned ? nil : group.laneId.flatMap { laneById[$0] }.flatMap { $0.archivedAt == nil ? $0 : nil },
      laneMenu: workLaneMenuActions,
      startsQuietZone: group.id == quietZoneStartGroupId,
      branch: duoLayout.isWide ? group.laneId.flatMap { laneById[$0]?.branchRef } : nil,
      minimal: duoLayout.isWide,
      computer: computer
    )
    .disabled(isLaneDeleting)
    .redacted(reason: isLaneDeleting ? .placeholder : [])
    // Opaque, not `.clear`: a pinned `List(.plain)` header is transparent by
    // default, so rows would scroll visibly underneath the lane name. This is
    // the same token `adeScreenBackground()` paints behind the list.
    .listRowBackground(ADEColor.pageBackground)
    .listRowSeparator(.hidden)
    .listRowInsets(workGroupedRowInsets)
  }

  @ViewBuilder
  private func workSessionGroupSection(_ group: WorkSessionGroup, notePlaces: WorkComputerNotePlaces) -> some View {
    // The singleton form: one top-level row in the lane, so the header would be
    // a divider carrying a name the row already says. The row takes the lane
    // identity instead (its meta line and its "Go to lane" / PR actions).
    //
    // Still a `Section`, headerless: it keeps `listSectionSpacing` in charge of
    // the gap to the neighbouring lane, and it gives the group an `.id` for the
    // lane deeplink to scroll to even when there is no header view to carry one.
    if group.isHeaderless {
      let rows = workTopLevelSessions(in: group)
      Section {
        ForEach(workListCells(rows)) { cell in
          workListCellView(cell, lastRowId: rows.last?.id, showsLaneIdentity: true, notePlaces: notePlaces)
        }
      }
      .id(group.listId)
    } else if group.isShelf {
      workShelfSection(group, notePlaces: notePlaces)
    } else {
      workSessionGroupSectionWithHeader(group, notePlaces: notePlaces)
    }
  }

  /// A real `Section` with a `header:`, not a header emitted as an ordinary row.
  /// `List(.plain)` only pins content passed as a section header — as plain rows
  /// these scrolled away, which is what made a long lane lose its name.
  @ViewBuilder
  private func workSessionGroupSectionWithHeader(
    _ group: WorkSessionGroup,
    notePlaces: WorkComputerNotePlaces
  ) -> some View {
    let isLaneDeleting = group.laneId.map(inputs.pendingLaneDeletionIds.contains) ?? false
    let collapsed = workGroupIsCollapsed(group)
    // Real lane sections get the accent rail; status/time headers span multiple
    // lanes, so a single lane color would be a lie there.
    let railColor: Color? = group.laneId == nil
      ? nil
      : LaneColorPalette.displayColor(forHex: group.laneColor).opacity(Self.workLaneRailOpacity)
    let computer = group.laneId.map {
      workRowComputer(laneId: $0, carriesNote: notePlaces.headers.contains(group.listId), namesLane: true)
    } ?? WorkRowComputer()

    Section {
      if group.isOrphaned && !collapsed {
        Text("The lane record is missing from the latest machine snapshot. Refresh to reconcile it. \(Brand.name) will not delete sessions, branches, worktrees, commits, or pull requests.")
          .font(.footnote)
          .foregroundStyle(.secondary)
          .padding(.horizontal, 12)
          .padding(.vertical, 8)
          .listRowBackground(Color.clear)
          .listRowSeparator(.hidden)
          .accessibilityIdentifier("work-orphan-session-explanation")
      }

      // Collapsed means an empty section body, never a hidden section: the
      // header has to stay on screen or there is no way back into the group.
      if !collapsed {
        let rows = workTopLevelSessions(in: group)
        ForEach(workListCells(rows)) { cell in
          // An expanded quiet lane holds only settled rows: the full card's
          // preview line and meta row are about work in flight, of which there is
          // none here.
          //
          // A row under a lane header does not repeat the lane name — the header
          // two rows up already says it, and the space is worth more as the model.
          //
          // Compactness is scoped to LANE groups on purpose. A quiet lane folds
          // to compact rows because its header still names the lane, but the
          // Snoozed and Settled shelves span lanes by construction and their
          // headers name none. A compact row names its lane only in small type,
          // so folding a shelf to compact would leave rows from different lanes
          // hard to tell apart at a glance.
          workListCellView(
            cell,
            firstRowId: rows.first?.id,
            lastRowId: rows.last?.id,
            compact: group.isQuiet && group.laneId != nil,
            showsLaneIdentity: group.laneId == nil,
            railColor: railColor,
            notePlaces: notePlaces
          )
        }
      }
    } header: {
      workSidebarSectionHeaderView(
        group,
        collapsed: collapsed,
        isLaneDeleting: isLaneDeleting,
        computer: computer
      )
    }
    // On the `Section`, not on the header row: the header is no longer a row of
    // its own, and the lane deeplink scrolls to this id.
    .id(group.listId)
  }

  @ViewBuilder
  private func workLoadMoreSessionsRow(allHistory: Bool) -> some View {
    let loading = isLoadingAnyMoreOlderWorkSessions
    Button {
      Task { await loadMoreWorkSessions() }
    } label: {
      HStack(spacing: 6) {
        if loading {
          ProgressView()
            .controlSize(.small)
        }
        Text(loading ? "Loading older…" : (allHistory ? "Show older sessions" : "Show older settled"))
          .font(.caption.weight(.medium))
          .foregroundStyle(ADEColor.textSecondary)
      }
      .frame(maxWidth: .infinity)
      .padding(.vertical, 8)
    }
    .buttonStyle(.plain)
    .disabled(loading)
    .listRowInsets(workGroupedRowInsets)
    .listRowBackground(Color.clear)
    .listRowSeparator(.hidden)
  }

  /// One Workstream Group: its header, then its chats lifted out of every lane.
  /// Laid out the way desktop's `renderWorkGroups` does it: a lane with one
  /// chat here is a plain row carrying its lane chip; a lane with several is a
  /// recessed lane cluster with its own small heading; snoozed and settled
  /// members fold into the group's own tails at the bottom. The group's colour
  /// is the rail down the whole section.
  @ViewBuilder
  private func workStreamGroupSection(_ bucket: WorkStreamGroupBucket, notePlaces: WorkComputerNotePlaces) -> some View {
    let collapsed = workStreamGroupIsCollapsed(bucket)
    let accent = WorkGroupAppearance.color(for: bucket.group.color)
    let railColor = accent.opacity(Self.workLaneRailOpacity)
    Section {
      if !collapsed {
        ForEach(workStreamListCells(bucket)) { cell in
          ListCell {
            if let shells = cell.shells {
              workShellsCell(cell, shells: shells, railColor: railColor)
            } else {
              WorkStreamGroupItemCell(
                item: cell.item,
                groupKey: bucket.canonicalKey,
                railColor: railColor,
                isFirst: cell.isFirst,
                isLast: cell.isLast,
                nextIsRow: cell.nextIsRow,
                wide: duoLayout.isWide,
                onToggleMarker: { marker in
                  let filterKey = workAutoExpandFilterKey
                  withAnimation(ADEMotion.quick(reduceMotion: reduceMotion)) {
                    if !filterKey.isEmpty {
                      transientAutoExpand.toggle(marker, filterKey: filterKey)
                    } else {
                      toggleCollapsed(marker)
                    }
                  }
                },
                laneComputer: { workRowComputer(laneId: $0, carriesNote: false, namesLane: true) }
              ) { session, layout in
                workSessionRow(
                  session,
                  compact: layout.compact,
                  showsLaneIdentity: layout.showsLane,
                  railColor: railColor,
                  isFirstInGroup: layout.isFirst,
                  showsDivider: layout.showsDivider,
                  clusterPosition: layout.cluster,
                  isLastInGroup: layout.isLast,
                  carriesNote: notePlaces.rows.contains(session.id)
                )
              }
            }
          }
          .workListCellTraits(insets: workGroupedRowInsets)
        }
      }
    } header: {
      WorkStreamGroupSectionHeader(
        bucket: bucket,
        collapsed: collapsed,
        canEdit: syncService.supportsWorkGroupEditing(memberSessionIds: bucket.allMemberIds),
        canDissolve: syncService.supportsWorkGroupDissolve(memberSessionIds: bucket.allMemberIds),
        onToggle: { toggleWorkStreamGroupCollapsed(bucket) },
        onEdit: { workGroupEditorTarget = bucket.editorTarget },
        onDissolve: { workGroupDissolveTarget = bucket.dissolveTarget },
        wide: duoLayout.isWide
      )
      .opacity(bucket.isQuiet && collapsed ? 0.72 : 1)
      .listRowBackground(ADEColor.pageBackground)
      .listRowSeparator(.hidden)
      .listRowInsets(workGroupedRowInsets)
    }
    .id("work-group-section:\(bucket.canonicalKey)")
  }

  private func workStreamGroupItems(_ bucket: WorkStreamGroupBucket) -> [WorkStreamGroupItem] {
    let filterKey = workAutoExpandFilterKey
    return buildWorkStreamGroupItems(
      bucket,
      shownSessionIds: sessionPresentation.topLevelDisplaySessionIds,
      openMarkers: collapsedSectionIds,
      lanesById: laneById,
      isTailOpen: filterKey.isEmpty ? nil : { marker in
        transientAutoExpand.isCollapsed(marker, filterKey: filterKey) != true
      }
    )
  }

  /// A group's rows, each followed by the shells filed under it.
  private func workListCells(_ rows: [TerminalSessionSummary]) -> [WorkListCell] {
    let drawers = sessionPresentation.shellDrawerByParentId
    guard !drawers.isEmpty else { return rows.map(WorkListCell.row) }
    return rows.flatMap { session -> [WorkListCell] in
      guard let shells = drawers[session.id] else { return [.row(session)] }
      return [.row(session), .shells(shells, under: session.id)]
    }
  }

  private func workListCellView(
    _ cell: WorkListCell,
    firstRowId: String? = nil,
    lastRowId: String?,
    compact: Bool = false,
    showsLaneIdentity: Bool,
    railColor: Color? = nil,
    notePlaces: WorkComputerNotePlaces
  ) -> some View {
    ListCell {
      switch cell {
      case .row(let session):
        workSessionRow(
          session,
          compact: compact,
          showsLaneIdentity: showsLaneIdentity,
          railColor: railColor,
          isFirstInGroup: session.id == firstRowId,
          showsDivider: session.id != lastRowId,
          carriesNote: notePlaces.rows.contains(session.id)
        )
      case .shells(let shells, let parentId):
        nestedChildDrawer(group: shells, railColor: railColor, showsDivider: parentId != lastRowId)
      }
    }
    .workListCellTraits(insets: workGroupedRowInsets)
  }

  private func workStreamListCells(_ bucket: WorkStreamGroupBucket) -> [WorkStreamListCell] {
    let items = workStreamGroupItems(bucket)
    let drawers = sessionPresentation.shellDrawerByParentId
    return items.enumerated().flatMap { index, item -> [WorkStreamListCell] in
      func cell(_ shells: WorkShellDrawer?) -> WorkStreamListCell {
        WorkStreamListCell(
          item: item,
          shells: shells,
          isFirst: index == 0,
          isLast: index == items.count - 1,
          nextIsRow: index + 1 < items.count && items[index + 1].isRow
        )
      }
      guard case .row(let session, _, _, _) = item, let shells = drawers[session.id] else { return [cell(nil)] }
      return [cell(nil), cell(shells)]
    }
  }

  /// The shells under a Workstream Group's row, with that row's edges.
  @ViewBuilder
  private func workShellsCell(_ cell: WorkStreamListCell, shells: WorkShellDrawer, railColor: Color) -> some View {
    let cluster: WorkStreamClusterPosition? = {
      guard case .row(_, _, _, let cluster) = cell.item else { return nil }
      return cluster
    }()
    nestedChildDrawer(
      group: shells,
      railColor: railColor,
      showsDivider: cell.nextIsRow && cluster != .last,
      clusterPosition: cluster,
      isLastInGroup: cell.isLast
    )
  }

  private func workSessionRow(
    _ session: TerminalSessionSummary,
    compact: Bool = false,
    showsLaneIdentity: Bool = true,
    railColor: Color? = nil,
    isFirstInGroup: Bool = false,
    showsDivider: Bool = false,
    clusterPosition: WorkStreamClusterPosition? = nil,
    isLastInGroup: Bool? = nil,
    carriesNote: Bool = false
  ) -> some View {
    // Only the shell drawer renders under a row, as a cell of its own
    // (`WorkListCell`). Nested subagents live in the parent's Chat Info; the
    // row itself carries their mark.
    let shellDrawer = sessionPresentation.shellDrawerByParentId[session.id]
    let isLastRowSegment = (isLastInGroup ?? !showsDivider) && shellDrawer == nil
    // A drawer under the last row of a lane cluster carries the cluster's
    // rounded bottom; the row above it stays square.
    let rowClusterPosition: WorkStreamClusterPosition? = shellDrawer != nil && clusterPosition == .last
      ? .middle
      : clusterPosition
    return steadySessionRow(
      sessionListRow(session, compact: compact, showsLaneIdentity: showsLaneIdentity, carriesNote: carriesNote)
    )
    // Rows are flush: no card, no inter-row inset. Their own vertical padding
    // is the gap, a hairline marks the boundary, and zero `listRowInsets`
    // keep the lane rail one unbroken line down the lane. The hairline goes
    // under the shell drawer instead when there is one, so the drawer reads
    // as part of its parent.
    .workRowHairline(showsDivider && shellDrawer == nil)
    .workStreamClusterSurface(rowClusterPosition)
    .workLaneAccentRail(
      railColor,
      gutter: workEffectiveRailGutter(compact: compact),
      isFirst: isFirstInGroup,
      isLast: isLastRowSegment
    )
    .background(WorkListRowPlace(rowId: session.id, keeper: bookkeeping.places))
  }

  /// A chat's shell drawer starts COLLAPSED (`workIsNestedDrawerCollapsed`).
  /// Collapsed, it is one thin mark under the card; opened, its rows render
  /// below that line in the compact form.
  @ViewBuilder
  private func nestedChildDrawer(
    group: WorkShellDrawer,
    railColor: Color?,
    showsDivider: Bool,
    clusterPosition: WorkStreamClusterPosition? = nil,
    isLastInGroup: Bool? = nil
  ) -> some View {
    let railGutter = workEffectiveRailGutter(compact: false)
    let isLastSegment = isLastInGroup ?? !showsDivider
    let leadingInset = Self.workChildShellIndent - 16 - (railColor == nil ? 0 : railGutter)
    if workIsNestedDrawerCollapsed(sectionId: group.collapsedSectionId, collapsedSectionIds: collapsedSectionIds) {
      let computer = workRowComputer(
        laneId: group.children.first?.laneId ?? "",
        carriesNote: false,
        namesLane: false
      )
      WorkNestedDrawerMark(group: group) {
        toggleNestedDrawer(group)
      }
      .opacity(computer.headerOpacity)
      .padding(.leading, leadingInset)
      .padding(.bottom, 4)
      .workRowHairline(showsDivider)
      .workStreamClusterSurface(clusterPosition)
      .workLaneAccentRail(
        railColor,
        gutter: railGutter,
        isFirst: false,
        isLast: isLastSegment
      )
    } else {
      WorkNestedSessionSection(
        group: group,
        onCollapse: { toggleNestedDrawer(group) }
      ) {
        ForEach(group.children) { child in
          steadySessionRow(sessionListRow(
            child,
            compact: true,
            // Drawn under its parent, which already names the lane.
            showsLaneIdentity: false
          ))
          .id(child.id)
        }
      }
      .padding(.leading, leadingInset)
      .padding(.bottom, 6)
      .workRowHairline(showsDivider)
      .workStreamClusterSurface(clusterPosition)
      .workLaneAccentRail(
        railColor,
        gutter: railGutter,
        isFirst: false,
        isLast: isLastSegment
      )
    }
  }

  private func toggleNestedDrawer(_ group: WorkShellDrawer) {
    withAnimation(ADEMotion.quick(reduceMotion: reduceMotion)) {
      toggleCollapsed(workNestedDrawerOpenMarker(sectionId: group.collapsedSectionId))
    }
  }

  private func steadySessionRow(_ row: WorkSessionListRow) -> some View {
    steadyRows(
      row.session.id,
      WorkSteadySessionRow(row, list: .init(drawnInputs.wrappedValue, layout: duoLayout, reduceMotion: reduceMotion))
    )
  }

  /// A shelf tile's menu is the row's own, so the two never offer different things.
  private func leadMenuRow(_ session: TerminalSessionSummary) -> WorkSessionListRow {
    sessionListRow(session, compact: false, showsLaneIdentity: true, asksCapabilities: true)
  }

  /// One argument list, two callers (the top-level session row and the nested
  /// child loop). `WorkSessionListRow` takes ~35 arguments, nearly all of them
  /// threaded straight off `self`; when they were spelled out at both call
  /// sites every new callback had to be added twice, and one of the two was
  /// eventually going to be missed. Only the arguments that genuinely differ
  /// between the callers are parameters here.
  ///
  /// List-cell concerns (`.id`, `.listRowInsets`, `.listRowBackground`,
  /// `.listRowSeparator`, the lane accent rail, vertical padding) stay at the
  /// call sites — those really do differ between the two.
  private func sessionListRow(
    _ listed: TerminalSessionSummary,
    compact: Bool,
    showsLaneIdentity: Bool,
    boardCard: Bool = false,
    carriesNote: Bool = false,
    mutedSessionIds: Set<String>? = nil,
    asksCapabilities: Bool = false,
    place openPlace: SyncPlace? = nil,
    openLead: SessionLeadConfig?? = nil
  ) -> WorkSessionListRow {
    // A held order keeps older copies of the rows; what a row says is new.
    var session = sessionPresentation.rowById[listed.id] ?? listed
    if let openLead { session.lead = openLead }
    let rest = syncService.cloudSessionRest(session.id)
    // Taken as the row and its menu are drawn: the list can go over to another
    // copy of the project while the menu is open.
    let place = openPlace ?? syncService.place(ofRow: session)
    let offers = asksCapabilities
      ? WorkRowCapabilities(syncService, sessionId: session.id, rest: rest)
      : bookkeeping.rowCapabilities.capabilities(syncService, sessionId: session.id, rest: rest)
    // Typed locals keep the row initializer (at the type-checker's limit)
    // free of conditional closure expressions.
    let live = rest == nil
    let leadActionsAvailable = live
      && workCanBeLead(toolType: session.toolType)
      && syncService.supportsLeadActions(sessionId: session.id, knownToolType: session.toolType)
    let rowLeadMenu: WorkSessionLeadMenuActions? = leadActionsAvailable
      ? WorkSessionLeadMenuActions(
        onPromote: { promoteSessionToLead($0, at: place) },
        onCustomize: { customizeLeadTarget = WorkSessionTarget(session: $0, place: place) },
        onDemote: { demoteSessionFromLead($0, at: place) },
        onSaveAsScout: session.isLead && syncService.canSaveLeadAsScout(sessionId: session.id)
          ? { scoutLeadTarget = WorkSessionTarget(session: $0, place: place) }
          : nil
      )
      : nil
    let rowAssignWorkGroup: ((TerminalSessionSummary, SessionWorkGroup?) -> Void)? = offers.workGroups ? workGroupAssignHandler : nil
    let rowCreateWorkGroup: ((TerminalSessionSummary) -> Void)? = offers.workGroups ? workGroupCreateHandler : nil
    let summary = effectiveChatSummaries[session.id]
    let parentReference = workOrchestrationParentId(session, summary: summary)
    var rowMoreMenu = WorkSessionMoreMenuActions(onOpenInWeb: openSessionInWeb)
    if live, isWorkAgentSession(session) {
      rowMoreMenu.onToggleArchive = { toggleArchive($0, at: place) }
    }
    // A side chat stays on its main chat's model.
    if offers.fallbackChain, isChatSession(session), summary?.sideChatParentSessionId == nil {
      rowMoreMenu.onFallbackChain = { menuQuestion = .fallbackChain(WorkSessionTarget(session: $0, place: place)) }
    }
    let isLegacyCtoWithoutScout = session.isCtoChild && nonEmptyTrimmed(session.parentBotId) == nil
    if !isLegacyCtoWithoutScout, let parentReference, workParentChatRowId(parentReference) != nil {
      rowMoreMenu.onOpenParent = { [syncService] row in syncService.openParentChat(of: row, sessionId: row.id, reportingTo: parentReference) }
    }
    // A chat that waits to be sent is the phone's own: it opens and is discarded here.
    let computer = workIsPendingChatCreationSession(session) ? WorkRowComputer() : workRowComputer(
      laneId: session.laneId,
      carriesNote: carriesNote,
      namesLane: showsLaneIdentity,
      readsNow: asksCapabilities
    )
    return WorkSessionListRow(
      session: session,
      place: place,
      lane: laneById[session.laneId],
      // Fall back to the resolved lane (name/branch match) so legacy sessions
      // with a stale laneId still surface their PR shortcut.
      pullRequest: lanePrTagsByLaneId[session.laneId]
        ?? lanePrTagsByLaneId[resolvedWorkNavigationLaneId(for: session, lanes: lanes)],
      chatSummary: effectiveChatSummaries[session.id],
      savedModel: sessionPresentation.savedModelById[session.id],
      isArchived: sessionPresentation.archivedSessionIds.contains(session.id),
      machineName: workSessionMachineName(laneId: session.laneId, options: inputs.machineFilterOptions),
      compact: compact,
      subagentMark: sessionPresentation.subagentMarkByParentId[session.id],
      showsLaneIdentity: showsLaneIdentity,
      waitingOnSubagent: sessionPresentation.busySubagentParentIds.contains(session.id),
      boardCard: boardCard,
      // The Duo's sessions column (and an iPad's) draws the wide row; a phone
      // keeps its own full-width row, and drawer shells their compact form.
      duoRow: duoLayout.isWide && !boardCard && !compact,
      isLaneDeleting: inputs.pendingLaneDeletionIds.contains(session.laneId),
      // Only beside the chat it opens; on a phone the row is under that chat.
      selectedSessionId: duoLayout.isWide ? openRoute?.sessionId : nil,
      isSelecting: isSelecting,
      isChecked: selectedSessionIds.contains(session.id),
      onLongPressSelect: startSelection,
      onToggleSelect: toggleSelection,
      onOpen: { session in openSession(session) },
      onPin: togglePin,
      onRename: beginRename,
      onStopRuntime: { session in stopRuntimeTarget = session },
      onDelete: { deleteChatSession($0, at: place) },
      onCopyId: copySessionId,
      onCopyDeepLink: copySessionDeepLink,
      onGoToLane: goToLane,
      onOpenPullRequest: openPullRequest,
      cloudRest: rest,
      lifecycleAvailable: offers.lifecycle,
      snoozeAvailable: offers.snooze,
      onSettle: settleSession,
      onDismissAndSettle: dismissAndSettleSession,
      onUnsettle: unsettleSession,
      onKeepActive: keepSessionActive,
      onSnooze: snoozeSession,
      onWake: wakeSession,
      onDemoteToPeer: demoteSessionToPeer,
      onPromoteToSubagent: promoteSessionToSubagent,
      parentChatTitle: nonEmptyTrimmed(session.parentBotId).map {
        workResolveParentScoutDisplay(botId: $0).displayName
      } ?? workParentChatRowId(parentReference).flatMap { parentId in
        effectiveChatSummaries[parentId]?.title
          ?? syncService.chatSummaryCache[parentId]?.title
          ?? syncService.remoteMachineRosterChat(sessionId: parentId)?.title
      },
      spawnKindUpdateAvailable: offers.spawnKind,
      deleteSessionAvailable: offers.deleteSession,
      onDeleteSession: { deleteWorkSession($0, at: place) },
      // An archived lane's row keeps its chip but offers no lane actions.
      laneMenu: laneById[session.laneId]?.archivedAt == nil ? workLaneMenuActions : nil,
      generateNamesAvailable: offers.generateNames,
      onGenerateNames: generateSessionNames,
      // Per chat: a chat on another machine (or in another project) is served
      // by that brain, so each item asks the host that owns THIS chat.
      tagAvailable: offers.tag,
      onSetTag: beginSetTag,
      workGroups: workStreamGroupsForAssignment,
      // Asked of the chat's own computer, which takes the command.
      onAssignWorkGroup: rowAssignWorkGroup,
      onCreateWorkGroup: rowCreateWorkGroup,
      restartAvailable: offers.restart,
      onRestartAgent: { session in restartAgentSession(session, stopFirst: false) },
      leadMenu: rowLeadMenu,
      moreMenu: rowMoreMenu,
      localHandoffAvailable: offers.localHandoff,
      crossMachineHandoffAvailable: offers.crossMachineHandoff
        || workCloudRestingMoveTarget(session: session, title: session.title, sync: syncService) != nil,
      crossMachineCancelAvailable: offers.crossMachineCancel,
      crossMachineRetryAvailable: offers.crossMachineRetry,
      autoHandoffAvailable: offers.autoHandoff,
      autoHandoffRuleCount: autoHandoffRuleIdsBySession[session.id]?.count,
      onHandoff: handleSessionHandoff,
      isMuted: isChatSession(session) && (mutedSessionIds ?? self.mutedSessionIds).contains(session.id),
      computer: computer
    )
  }

  var renamePresentedBinding: Binding<Bool> {
    Binding(
      get: { renameTarget != nil },
      set: { presented in
        if !presented {
          renameTarget = nil
          renameText = ""
        }
      }
    )
  }

  var stopRuntimePresentedBinding: Binding<Bool> {
    Binding(
      get: { stopRuntimeTarget != nil },
      set: { presented in
        if !presented {
          stopRuntimeTarget = nil
        }
      }
    )
  }

  /// Lane and status filters count; search does not (it is visible in the
  /// field itself). Drives the filter chip's active state inside the field.
  var workActiveFilterCount: Int {
    (selectedStatus != .all ? 1 : 0)
      + (selectedLaneId != "all" ? 1 : 0)
      + workNormalizeMachineFilter(workParseMachineFilter(machineFilterStorage), options: inputs.machineFilterOptions).count
  }

  var workHeaderActions: WorkRootHeaderActions {
    WorkRootHeaderActions(
      onBackToHub: { syncService.showProjectHub() },
      onNewChat: pushNewChatRoute,
      onCancelSelection: exitSelectionMode,
      onOpenActivity: { syncService.attentionDrawerPresented = true },
      onOpenLinear: {
        syncService.linearPaneAttachSessionId = nil
        syncService.linearPanePresented = true
      },
      onOpenCursorCloud: { syncService.cursorCloudPanePresented = true },
      onOpenCloud: { syncService.cloudPanePresented = true },
      onOpenGitHubIssues: { syncService.githubIssuesPanePresented = true },
      onOpenSettings: { syncService.settingsPresented = true }
    )
  }

  func clearWorkFilters() {
    restoreWorkViewStateAfterDeeplink()
    searchText = ""
    selectedLaneId = "all"
    selectedStatus = .all
    machineFilterStorage = ""
  }
}

/// The Work list is built in parts, each a non-generic view that SwiftUI builds
/// after its parent has returned (why: `WorkSessionDestinationContent.body`). The
/// parts own no state: everything stays with the screen.
private struct WorkRootListRowsPart: View {
  let screen: () -> WorkRootListScreen
  let duoColumn: Bool
  var body: some View { screen().workListRows(duoColumn: duoColumn) }
}

private struct WorkRootOpenPagePart: View {
  let screen: () -> WorkRootListScreen
  /// The part draws from a copy of the screen, so the screen has to be the one
  /// that reads it: a fold then makes a new copy.
  let layout: DuoLayout
  var body: some View { screen().workOpenPageTracking }
}

private struct WorkRootListChromePart: View {
  let screen: () -> WorkRootListScreen
  let duoColumn: Bool
  var body: some View { screen().workListChromeContainer(duoColumn: duoColumn) }
}

private struct WorkRootListScopePart: View {
  let screen: () -> WorkRootListScreen
  let duoColumn: Bool
  var body: some View { screen().workListScope(duoColumn: duoColumn) }
}

private struct WorkRootListTasksPart: View {
  let screen: () -> WorkRootListScreen
  let proxy: ScrollViewProxy
  let duoColumn: Bool
  var body: some View { screen().workListTasks(proxy: proxy, duoColumn: duoColumn) }
}

private struct WorkRootListAlertsPart: View {
  let screen: () -> WorkRootListScreen
  let proxy: ScrollViewProxy
  let duoColumn: Bool
  var body: some View { screen().workListAlerts(proxy: proxy, duoColumn: duoColumn) }
}

private struct WorkRootListHandoffSheetsPart: View {
  let screen: () -> WorkRootListScreen
  let proxy: ScrollViewProxy
  let duoColumn: Bool
  var body: some View { screen().workListHandoffSheets(proxy: proxy, duoColumn: duoColumn) }
}

private struct WorkRootListSessionMenuPart: View {
  let screen: () -> WorkRootListScreen
  let proxy: ScrollViewProxy
  let duoColumn: Bool
  var body: some View { screen().workListSessionMenu(proxy: proxy, duoColumn: duoColumn) }
}

extension View {
  /// A flush cell: no inset, no fill, no system hairline. On the `ListCell`,
  /// where `List` reads them.
  func workListCellTraits(insets: EdgeInsets) -> some View {
    listRowInsets(insets)
      .listRowBackground(Color.clear)
      .listRowSeparator(.hidden)
  }

  /// Hairline at the bottom of a flush row, between siblings of one group.
  /// The last row of a group has none: section spacing and the next header
  /// already mark that boundary.
  /// Always the same view: a row that becomes the last one keeps its identity.
  func workRowHairline(_ visible: Bool) -> some View {
    overlay(alignment: .bottom) {
      Rectangle()
        .fill(ADEColor.glassBorder)
        .frame(height: 0.5)
        .padding(.leading, 4)
        .opacity(visible ? 1 : 0)
        .accessibilityHidden(true)
    }
  }

  /// Indents a session cell into a lane or Workstream Group section and draws
  /// the group's accent as a 1pt vertical rail centered at x = 9pt (directly
  /// under the section header's 10pt disclosure chevron at x = 4..14).
  ///
  /// Deliberately padding + overlay rather than wrapping the row in an `HStack`
  /// with the rail as a sibling: the geometry is identical, but the session row
  /// stays the root view of its list cell. `WorkSessionListRow` attaches
  /// `.swipeActions` and `.contextMenu` to its own body, and burying that body
  /// inside a container view inside the cell puts those row-level modifiers at
  /// the mercy of how far SwiftUI propagates them. Keep the row at the root.
  ///
  /// A nil color means no rail and no indent — status and time sections span
  /// several lanes, so there is no single lane color that would be true there.
  @ViewBuilder
  func workLaneAccentRail(
    _ color: Color?,
    gutter: CGFloat = WorkRootListScreen.workLaneRailGutter,
    isFirst: Bool = false,
    isLast: Bool = false
  ) -> some View {
    if let color {
      // One point, starting a point below the first row's top: it reads as the
      // header's chevron continuing down the group, not as a border drawn
      // beside it. A heavier rail inset from the header competed with the
      // chevron above it.
      let railWidth: CGFloat = 1
      padding(.leading, gutter)
        .overlay(alignment: .leading) {
          Capsule(style: .continuous)
            .fill(color)
            .frame(width: railWidth)
            // Whole points: an 8.5pt offset straddles a pixel, and each list
            // cell rounded it its own way, so the rail stepped sideways a
            // pixel between rows.
            .padding(.leading, (WorkRootListScreen.workLaneRailCenterX - railWidth / 2).rounded(.down))
            .padding(.top, isFirst ? 1 : 0)
            .padding(.bottom, isLast ? 10 : 0)
            .accessibilityHidden(true)
        }
    } else {
      self
    }
  }
}

/// The last row of Work's Archived filter: Settings › Deleted & Archived,
/// on Recently deleted, showing chats.
struct WorkRecentlyDeletedChatsLink: View {
  let action: () -> Void

  var body: some View {
    Button(action: action) {
      HStack(spacing: 8) {
        Image(systemName: "clock.arrow.circlepath")
          .font(.footnote.weight(.semibold))
          .accessibilityHidden(true)
        Text("Recently deleted chats")
          .font(.footnote.weight(.medium))
        Spacer(minLength: 0)
        Image(systemName: "chevron.right")
          .font(.caption2.weight(.semibold))
          .foregroundStyle(ADEColor.textMuted)
          .accessibilityHidden(true)
      }
      .foregroundStyle(ADEColor.textSecondary)
      .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
      .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .accessibilityHint("Opens Settings, Deleted and archived")
  }
}

// MARK: - The cover display's trailing column

extension View {
  /// The iPhone Duo's cover display keeps a column down its right edge (the
  /// status bar, and held upright the tab rail), and iOS's trailing safe area
  /// already stops the list short of it. The rows' own trailing inset on top
  /// of that left a wider gap at the column than at the left edge. While the
  /// trailing safe area is that much larger than the leading one, the list's
  /// trailing margin gives the rows' inset back, so both sides read alike.
  /// Equal insets (an iPhone held sideways) change nothing.
  func workListTrailingColumnMargin(enabled: Bool, rowInset: CGFloat) -> some View {
    modifier(WorkListTrailingColumnMargin(enabled: enabled, rowInset: rowInset))
  }
}

private struct WorkListTrailingColumnMargin: ViewModifier {
  let enabled: Bool
  let rowInset: CGFloat
  @State private var insets = EdgeInsets()

  func body(content: Content) -> some View {
    let columned = enabled && insets.trailing - insets.leading > rowInset
    // A plain list's content margins don't move its rows sideways; its rows
    // follow the safe area. So the list stops taking the window's trailing
    // safe area and adds back all of it but the rows' inset.
    content
      .safeAreaPadding(.trailing, columned ? insets.trailing - rowInset : 0)
      .ignoresSafeArea(.container, edges: columned ? .trailing : [])
      // Read outside the ignore: a view that reaches into the safe area
      // still reports it, so this never flips with its own answer.
      .onGeometryChange(for: EdgeInsets.self) { proxy in
        proxy.safeAreaInsets
      } action: { next in
        insets = next
      }
  }
}
