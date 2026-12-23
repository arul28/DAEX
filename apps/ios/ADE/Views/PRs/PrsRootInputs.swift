import SwiftUI

/// What the PRs screen draws from `SyncService` and the fleet, narrowed so an
/// unrelated publish does not re-render it. While the tab is hidden only
/// navigation requests and the project are tracked, and the rest stays as it
/// was last drawn.
struct PrsRootInputs: Equatable {
  var isActive = false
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
  var prsStatus = SyncDomainStatus.disconnected
  var projectHostIsLive = false
  var suppressHydrationNotices = false
  var rootActionLabel: String?
  var supportsLink = false
  var supportsAutoMap = false
  var prsProjectionRevision = 0
  var prsRemoteRevision = 0
  var githubPrSnapshotCacheRevision = 0
  var focusedMachineKey: String?
  var focusedMachineName = ""
  var focusedRunningCount = 0
  var liveMachineKeys: [String] = []
  /// The project's GitHub repository, read straight from GitHub, when its
  /// computer is not reachable and the account can read GitHub (spec 3.10).
  var directRepoOwner: String?
  var directRepoName: String?
  /// The computer the lane info waits for, from the account's copies.
  var directComputerName: String?

  /// `lastDrawn` is what the tab showed before it was hidden.
  @MainActor
  init(_ sync: SyncService, fleet: MachineFleet, isActive: Bool, rootActionKey: String, lastDrawn: PrsRootInputs? = nil) {
    let scope = sync.screenScope
    if !isActive, let lastDrawn, lastDrawn.scope == scope { self = lastDrawn }
    self.isActive = isActive
    self.scope = scope
    activeProjectId = sync.activeProjectId
    requestedPrNavigationId = sync.requestedPrNavigation?.id
    guard isActive else { return }
    connectionState = sync.presentedConnectionState
    isConnected = sync.connectionState == .connected
    isDialing = connectionState == .connecting && sync.lastConnectAttemptFailure == nil
    prsStatus = sync.status(for: .prs)
    projectHostIsLive = sync.projectHostIsLive
    suppressHydrationNotices = sync.shouldSuppressDomainHydrationNotices
    rootActionLabel = sync.prActionLabel(forKey: rootActionKey)
    supportsLink = sync.supportsRemoteAction("prs.linkToLane")
    supportsAutoMap = sync.supportsRemoteAction("prs.createLaneFromPrBranch")
    prsProjectionRevision = sync.prsProjectionRevision
    prsRemoteRevision = sync.prsRemoteRevision
    githubPrSnapshotCacheRevision = sync.githubPrSnapshotCacheRevision
    focusedMachineKey = sync.focusedMachineKey
    focusedMachineName = sync.focusedMachineDisplayName
    focusedRunningCount = sync.activeProject.flatMap { sync.rosterProject(for: $0) }?.runningCount ?? 0
    liveMachineKeys = fleet.liveMachineKeys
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

/// The account project with a copy at `folder`'s path: on the focused
/// computer first, else the only project with a copy at that path. A folder
/// cached from an offline computer can carry neither its repository nor its
/// account id.
@MainActor
private func prsAccountProject(forFolder folder: MobileProjectSummary, sync: SyncService) -> AccountProject? {
  guard let rootPath = folder.rootPath, !rootPath.isEmpty else { return nil }
  let live = AccountProjectStore.shared.liveProjects
  if let machineKey = AccountService.shared.machine(forFleetKey: sync.focusedMachineKey)?.machineKey,
     let match = live.first(where: { $0.copies.contains { $0.machineKey == machineKey && $0.rootPath == rootPath } }) {
    return match
  }
  let atPath = live.filter { $0.copies.contains { $0.rootPath == rootPath } }
  return atPath.count == 1 ? atPath[0] : nil
}

/// The PRs tab: a thin shell over `PrsRootInputs`; the screen behind it is
/// `.equatable()` on them (the Work tab's pattern).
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

  @MainActor
  private final class LastDrawn {
    var inputs: PrsRootInputs?
  }
  @State private var lastDrawn = LastDrawn()

  private var inputs: PrsRootInputs {
    let next = PrsRootInputs(
      syncService,
      fleet: machineFleet,
      isActive: isActive,
      rootActionKey: PRsTabView.rootActionKey,
      lastDrawn: lastDrawn.inputs
    )
    lastDrawn.inputs = next
    return next
  }

  var body: some View {
    if syncService.projectSupportsPullRequests {
      PRsTabView(
        syncService: syncService,
        machineFleet: machineFleet,
        isActive: isActive,
        inputs: inputs
      )
      .equatable()
    }
  }
}
