import SwiftUI

/// What the PRs screen draws from `SyncService` and the fleet, narrowed so an
/// unrelated publish does not re-render it. While the tab is hidden only
/// navigation requests and the project are tracked, and the rest stays as it
/// was last drawn.
struct PrsRootInputs: Equatable {
  /// Whose rows the tab shows (`SyncService.screenScope`).
  var scope = "no-project"
  var activeProjectId: String?
  var requestedPrNavigationId: String?
  // Tracked only while the tab is visible.
  /// As the screens present it: a return to the app changes nothing here.
  var connectionState: RemoteConnectionState = .disconnected
  /// The link's own state: reads wait for it, nothing is drawn from it.
  var isConnected = false
  /// Nothing has answered or failed yet, so the computer may be online.
  var isDialing = false
  /// `SyncService.isReachingWorkspaceOwner`.
  var isReachingComputer = false
  var prsStatus = SyncDomainStatus.disconnected
  var projectHostIsLive = false
  var hasHostProfile = false
  var projectIconDataUrl: String?
  var suppressHydrationNotices = false
  var rootActionLabel: String?
  var supportsLink = false
  var supportsAutoMap = false
  var githubPrSnapshotCacheRevision = 0
  var workspaceMachineKey: String?
  var workspaceMachineName = ""
  var workspaceRunningCount = 0
  var liveMachineKeys: [String] = []
  /// The other computers that are off (`showsOffline`), sorted.
  var offlineMachineKeys: [String] = []
  var workspaceOwnerIsOffline = false
  /// The project's GitHub repository, read straight from GitHub, when its
  /// computer is not reachable and the account can read GitHub (spec 3.10).
  var directRepoOwner: String?
  var directRepoName: String?
  /// The computer the lane info waits for, from the account's copies.
  var directComputerName: String?

  /// `lastDrawn` is what the tab showed before it was hidden. Whether it is
  /// shown is not an input: that would redraw the tab on every switch.
  @MainActor
  init(_ sync: SyncService, fleet: MachineFleet, isActive: Bool, rootActionKey: String, lastDrawn: PrsRootInputs? = nil) {
    let scope = sync.screenScope
    let kept = lastDrawn?.scope == scope ? lastDrawn : nil
    if !isActive, let kept { self = kept }
    self.scope = scope
    activeProjectId = sync.activeProjectId
    requestedPrNavigationId = sync.requestedPrNavigation?.id
    // A hidden tab reads once, for its first frame (`TabsAhead`).
    guard isActive || kept == nil else { return }
    connectionState = sync.presentedConnectionState
    isConnected = sync.connectionState == .connected
    isDialing = connectionState == .connecting && sync.lastConnectAttemptFailure == nil
    hasHostProfile = sync.activeHostProfile != nil
    isReachingComputer = sync.isReachingWorkspaceOwner
    prsStatus = sync.status(for: .prs)
    projectHostIsLive = sync.projectHostIsLive
    projectIconDataUrl = sync.projects.first { $0.id == sync.activeProjectId }?.iconDataUrl
    suppressHydrationNotices = sync.shouldSuppressDomainHydrationNotices
    rootActionLabel = sync.prActionLabel(forKey: rootActionKey)
    supportsLink = sync.supportsRemoteAction("prs.linkToLane")
    supportsAutoMap = sync.supportsRemoteAction("prs.createLaneFromPrBranch")
    githubPrSnapshotCacheRevision = sync.githubPrSnapshotCacheRevision
    workspaceMachineKey = sync.workspaceMachineKey
    workspaceMachineName = sync.workspaceMachineDisplayName
    workspaceRunningCount = sync.activeProject.flatMap { sync.rosterProject(for: $0) }?.runningCount ?? 0
    liveMachineKeys = fleet.liveMachineKeys
    // The open computer's other folders of the repository are read with them.
    if isConnected { liveMachineKeys += sync.workspaceMachineOtherCheckouts().map(\.id) }
    offlineMachineKeys = fleet.machines.filter(\.showsOffline).map(\.machineKey).sorted()
    workspaceOwnerIsOffline = sync.workspaceMachineShowsOffline
    // Not connected covers a computer the phone is still trying to reach: an
    // offline computer stays "connecting" while the phone retries. A link that
    // is only coming back after a pause in the background is not offline.
    if !sync.presentedLink.showsLive,
       AccountService.shared.phase == .signedIn,
       GitHubAccountConnection.shared.state != .unsupported,
       let project = sync.activeProject {
      let accountProject = sync.accountProjectForActiveProject() ?? prsAccountProject(forFolder: project, sync: sync)
      if let accountProject {
        // Its account project says where it lives (a cached folder can lack
        // its repository): off github.com, nothing is asked of GitHub.
        if let repo = accountProject.gitHubRepo {
          directRepoOwner = repo.owner
          directRepoName = repo.name
        }
      } else if !sync.restingProjectIsNotOnGitHub {
        directRepoOwner = project.repoOwner
        directRepoName = project.repoName
      }
      // The computer that holds this folder, which can differ from the one
      // the phone tried last.
      if let rootPath = project.rootPath,
         let copy = accountProject?.copies.first(where: { $0.rootPath == rootPath }) {
        directComputerName = AccountService.shared.machines.first { $0.machineKey == copy.machineKey }?.presentedName
      }
    }
  }
}

extension SyncService {
  /// Not reached yet, and too soon to say that it is off. A dial that fails
  /// and starts again inside that time does not change it.
  var isReachingWorkspaceOwner: Bool {
    guard presentedConnectionState != .connected, workspaceRowState == .holding else { return false }
    if connectionState == .connecting { return true }
    return activeHostProfile != nil && relayAuthorizationRequirement == nil && lastPairingFailure == nil
  }
}

/// The account project with a copy at `folder`'s path: on the open
/// computer first, else the only project with a copy at that path. A folder
/// cached from an offline computer can carry neither its repository nor its
/// account id.
@MainActor
private func prsAccountProject(forFolder folder: MobileProjectSummary, sync: SyncService) -> AccountProject? {
  guard let rootPath = folder.rootPath, !rootPath.isEmpty else { return nil }
  let live = AccountProjectStore.shared.liveProjects
  if let machineKey = AccountService.shared.machine(forFleetKey: sync.workspaceMachineKey)?.machineKey,
     let match = live.first(where: { $0.copies.contains { $0.machineKey == machineKey && $0.rootPath == rootPath } }) {
    return match
  }
  let atPath = live.filter { $0.copies.contains { $0.rootPath == rootPath } }
  return atPath.count == 1 ? atPath[0] : nil
}

/// The PRs tab: a thin shell over `PrsRootInputs`; the screen behind it is
/// a `SteadyView` on them (the Work tab's pattern).
struct PRsTabShell: View {
  @ObservedObject private var syncPublishes = SyncMenuSafePublisher.shared
  private var syncService: SyncService { syncPublishes.service }
  @EnvironmentObject private var machineFleet: MachineFleet
  /// Sign-in and sign-out change whether the tab can read GitHub directly.
  @ObservedObject private var account = AccountService.shared
  @ObservedObject private var github = GitHubAccountConnection.shared
  /// A lane computer's label changed: the direct-PR header names it again.
  @ObservedObject private var laneLabels = CloudLaneComputerLabelsRevision.shared
  var isActive = true

  @State private var lastDrawn = LastDrawn<PrsRootInputs>()
  @State private var steady = SteadyViewHolder<PRsTabView>()

  private var inputs: PrsRootInputs {
    let next = PrsRootInputs(
      syncService,
      fleet: machineFleet,
      isActive: isActive,
      rootActionKey: PRsTabView.rootActionKey,
      lastDrawn: lastDrawn.value
    )
    lastDrawn.value = next
    return next
  }

  var body: some View {
    if syncService.projectSupportsPullRequests {
      steady(PRsTabView(
        syncService: syncService,
        machineFleet: machineFleet,
        inputs: inputs
      ))
    }
  }
}

// MARK: - Work that runs only in the tab on screen

/// `.task(id:)` for the tab on screen: it stops when the tab is left and
/// starts again on the way back. It reads `\.tabIsActive` here, so a switch
/// runs this and not the screen around it. A nil `id` runs nothing.
private struct ActiveTabTask<ID: Equatable & Sendable>: ViewModifier {
  let id: ID?
  let inForegroundOnly: Bool
  let action: @MainActor (ID) async -> Void
  @Environment(\.tabIsActive) private var tabIsActive
  @Environment(\.scenePhase) private var scenePhase

  func body(content: Content) -> some View {
    let runs = tabIsActive && (!inForegroundOnly || scenePhase == .active)
    let key = runs ? id : nil
    content.task(id: key) {
      guard let key else { return }
      await action(key)
    }
  }
}

/// `ActiveTabTask` for an `id` with a revision of the app's data in it. It is
/// read here: among a screen's inputs, each new revision drew the whole screen
/// again before the read it starts had anything new to show.
private struct SyncedTabTask<ID: Equatable & Sendable>: ViewModifier {
  let id: @MainActor () -> ID?
  let action: @MainActor (ID) async -> Void
  @ObservedObject private var syncPublishes = SyncMenuSafePublisher.shared

  func body(content: Content) -> some View {
    content.activeTabTask(id: id(), action)
  }
}

/// The same for `onActiveTabChange`.
private struct SyncedTabChange<Value: Equatable>: ViewModifier {
  let value: @MainActor () -> Value?
  let action: @MainActor (Value) -> Void
  @ObservedObject private var syncPublishes = SyncMenuSafePublisher.shared

  func body(content: Content) -> some View {
    content.onActiveTabChange(of: value(), action)
  }
}

/// `.onChange(of:initial:)` for the tab on screen: also runs when the tab is
/// opened again, and not at all behind another one.
private struct ActiveTabChange<Value: Equatable>: ViewModifier {
  let value: Value?
  let action: @MainActor (Value) -> Void
  @Environment(\.tabIsActive) private var tabIsActive

  func body(content: Content) -> some View {
    content.onChange(of: tabIsActive ? value : nil, initial: true) { _, shown in
      if let shown { action(shown) }
    }
  }
}

extension View {
  func activeTabTask<ID: Equatable & Sendable>(
    id: ID?,
    inForegroundOnly: Bool = false,
    _ action: @escaping @MainActor (ID) async -> Void
  ) -> some View {
    modifier(ActiveTabTask(id: id, inForegroundOnly: inForegroundOnly, action: action))
  }

  func activeTabTask<ID: Equatable & Sendable>(
    synced id: @escaping @MainActor () -> ID?,
    _ action: @escaping @MainActor (ID) async -> Void
  ) -> some View {
    modifier(SyncedTabTask(id: id, action: action))
  }

  func onActiveTabChange<Value: Equatable>(
    synced value: @escaping @MainActor () -> Value?,
    _ action: @escaping @MainActor (Value) -> Void
  ) -> some View {
    modifier(SyncedTabChange(value: value, action: action))
  }

  func onActiveTabChange<Value: Equatable>(
    of value: Value?,
    _ action: @escaping @MainActor (Value) -> Void
  ) -> some View {
    modifier(ActiveTabChange(value: value, action: action))
  }
}
