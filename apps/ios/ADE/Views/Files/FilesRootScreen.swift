import Combine
import SwiftUI
import UIKit

struct FilesProofWorkspace: Equatable {
  let scope: String
  let id: String
  let laneId: String
  let owner: LaneDetailAddress?

  @MainActor
  init?(_ workspace: FilesWorkspace?, sync: SyncService) {
    guard let workspace, let laneId = workspace.laneId else { return nil }
    scope = sync.screenScope
    id = workspace.id
    self.laneId = laneId
    let route = try? sync.laneDetailAddress(laneId)
    owner = workspace.checkoutProjectId.map { $0 == route?.project } == false ? nil : route
  }
}

struct FilesProofArtifactsReloadKey: Equatable {
  let workspace: FilesProofWorkspace?
  let revision: Int
  let refresh: Int
  let reachable: Bool
}

struct FilesProofResult: Equatable {
  let workspace: FilesProofWorkspace
  let artifacts: [ComputerUseArtifactSummary]
  let error: String?
}

struct FilesProofSelection: Identifiable {
  let artifact: ComputerUseArtifactSummary
  let owner: LaneDetailAddress
  var id: String { owner.key + "|" + artifact.id }
}

/// Every `SyncService` value the Files browser draws from or keys work on.
/// `FilesRootContent` re-renders for nothing else the service publishes, so a
/// value its body (or a helper the body calls) reads must be here too. While
/// the tab is hidden only the project and the deep link are tracked, and the
/// rest stays as it was last drawn.
struct FilesRootInputs: Equatable {
  /// Whose files these are (`SyncService.screenScope`).
  var scope = "no-project"
  var activeProjectId: String?
  var requestedFilesNavigationId: String?
  // Tracked only while the browser is on screen.
  /// As the screens present it: a return to the app changes nothing here.
  var connectionState: RemoteConnectionState = .disconnected
  /// The link's own state: a read that waited for it runs again.
  var isConnected = false
  var projectHostIsLive = false
  var suppressHydrationNotices = false
  var filesStatus = SyncDomainStatus.disconnected
  var projectIconDataUrl: String?
  var hasHostProfile = false
  var needsRelayAuthorization = false
  /// `SyncService.isReachingWorkspaceOwner`.
  var isReachingComputer = false
  /// Another computer's workspace is usable while that computer is live
  /// (`canUseLiveFileActions`). With the open computer's other folders of the
  /// repository while it is connected: they are read as the others are.
  var liveMachineKeys: [String] = []
  /// Whether another computer can be asked (`SyncService.laneComputerLink`).
  var machineLinks: [String: LaneComputerLink] = [:]
  /// The other computers that are off (`showsOffline`), sorted.
  var offlineMachineKeys: [String] = []
  /// The open project's own computer. A DAEX Cloud computer is never off.
  var workspaceOwnerIsOffline = false
  var workspaceMachineKey: String?
  var workspaceMachineName = ""
  /// Why that computer is not reached, while it is not.
  var connectionError: String?

  /// `lastDrawn` is what the browser showed before it was hidden. Whether it
  /// is shown is not an input: that would redraw it on every switch.
  @MainActor
  init(_ sync: SyncService, isActive: Bool, lastDrawn: FilesRootInputs? = nil) {
    let scope = sync.screenScope
    let kept = lastDrawn?.scope == scope ? lastDrawn : nil
    if !isActive, let kept { self = kept }
    self.scope = scope
    activeProjectId = sync.activeProjectId
    requestedFilesNavigationId = sync.requestedFilesNavigation?.id
    // A hidden tab reads once, for its first frame (`TabsAhead`).
    guard isActive || kept == nil else { return }
    connectionState = sync.presentedConnectionState
    isConnected = sync.connectionState == .connected
    projectHostIsLive = sync.projectHostIsLive
    suppressHydrationNotices = sync.shouldSuppressDomainHydrationNotices
    filesStatus = sync.status(for: .files)
    projectIconDataUrl = sync.projects.first { $0.id == sync.activeProjectId }?.iconDataUrl
    hasHostProfile = sync.activeHostProfile != nil
    needsRelayAuthorization = sync.relayAuthorizationRequirement != nil
    isReachingComputer = sync.isReachingWorkspaceOwner
    liveMachineKeys = sync.machineFleet?.liveMachineKeys ?? []
    if isConnected { liveMachineKeys += sync.workspaceMachineOtherCheckouts().map(\.id) }
    let machineKeys = (sync.machineFleet?.machines ?? []).map(\.machineKey)
    machineLinks = Dictionary(
      machineKeys.map { ($0, sync.laneComputerLink(workRemoteLaneId(machineKey: $0, laneId: "any"))) },
      uniquingKeysWith: { first, _ in first }
    )
    offlineMachineKeys = (sync.machineFleet?.machines ?? []).filter(\.showsOffline).map(\.machineKey).sorted()
    workspaceOwnerIsOffline = sync.workspaceMachineShowsOffline
    workspaceMachineKey = sync.workspaceMachineKey
    workspaceMachineName = sync.workspaceMachineDisplayName
    if workspaceOwnerIsOffline || connectionState != .connected || needsRelayAuthorization {
      // Kept from the drop on, so the notice has its reason when it comes.
      // Each automatic try clears the text first: the last one stays until the
      // next, or the notice would change every half minute.
      connectionError = sync.lastError ?? kept?.connectionError
    } else {
      connectionError = nil
    }
  }
}

/// Tells the Files shell when another computer comes, goes or counts as off:
/// the fleet does not publish through `SyncService`.
@MainActor
private final class FilesFleetStates: ObservableObject {
  private struct MachineLink: Equatable {
    let machineKey: String
    let state: MachineFleet.MachineState
    let rowState: MachineRowState
    let hasLink: Bool
  }

  private weak var fleet: MachineFleet?
  private var subscription: AnyCancellable?

  func follow(_ next: MachineFleet?) {
    guard next !== fleet else { return }
    fleet = next
    // Its rosters change several times a second and are of no interest here.
    subscription = next?.$machines
      .map { machines in
        machines.map {
          MachineLink(machineKey: $0.machineKey, state: $0.state, rowState: $0.rowState, hasLink: $0.hasLink)
        }
      }
      .removeDuplicates()
      .dropFirst()
      .sink { [weak self] _ in self?.objectWillChange.send() }
  }
}

/// The Files browser: a thin shell over `FilesRootInputs`; the screen behind
/// it is a `SteadyView` on them (the Work tab's pattern).
struct FilesRootScreen: View {
  @ObservedObject private var syncPublishes = SyncMenuSafePublisher.shared
  @StateObject private var fleetStates = FilesFleetStates()
  /// The tab this browser is in: its own, or Work's for a chat's pane.
  @Environment(\.tabIsActive) private var tabIsActive
  private let preferredLaneId: String?
  private let embeddedInPane: Bool
  // Where a fixture opens the browser; read once, when it first mounts.
  private let initialWorkspaceId: String?
  private let initialNavigationPath: [FilesRoute]
  private let initialTransitionPath: String?

  @State private var lastDrawn = LastDrawn<FilesRootInputs>()
  @State private var steady = SteadyViewHolder<FilesRootContent>()

  init(
    preferredLaneId: String? = nil,
    embeddedInPane: Bool = false,
    selectedWorkspaceId: String? = nil,
    navigationPath: [FilesRoute] = [],
    selectedFileTransitionPath: String? = nil
  ) {
    self.preferredLaneId = preferredLaneId
    self.embeddedInPane = embeddedInPane
    initialWorkspaceId = selectedWorkspaceId
    initialNavigationPath = navigationPath
    initialTransitionPath = selectedFileTransitionPath
  }

  private var inputs: FilesRootInputs {
    let service = syncPublishes.service
    fleetStates.follow(service.machineFleet)
    let next = FilesRootInputs(service, isActive: tabIsActive, lastDrawn: lastDrawn.value)
    lastDrawn.value = next
    return next
  }

  var body: some View {
    steady(FilesRootContent(
      syncService: syncPublishes.service,
      inputs: inputs,
      preferredLaneId: preferredLaneId,
      embeddedInPane: embeddedInPane,
      selectedWorkspaceId: initialWorkspaceId,
      navigationPath: initialNavigationPath,
      selectedFileTransitionPath: initialTransitionPath
    ))
  }
}

struct FilesRootContent: View, Equatable {
  @Environment(\.accessibilityReduceMotion) var reduceMotion
  @Environment(\.duoLayout) var duoLayout
  /// Deliberately not observed: what the body reads from it is in `inputs`.
  let syncService: SyncService
  let inputs: FilesRootInputs
  @Namespace var fileTransitionNamespace
  /// Set by the Work tools pane: the same browser, scoped to a chat's lane
  /// workspace, in one column with no claim on the Files tab's deeplinks.
  let preferredLaneId: String?
  let embeddedInPane: Bool

  init(
    syncService: SyncService,
    inputs: FilesRootInputs,
    preferredLaneId: String?,
    embeddedInPane: Bool,
    selectedWorkspaceId: String?,
    navigationPath: [FilesRoute],
    selectedFileTransitionPath: String?
  ) {
    self.syncService = syncService
    self.inputs = inputs
    self.preferredLaneId = preferredLaneId
    self.embeddedInPane = embeddedInPane
    _browser = StateObject(wrappedValue: FilesBrowserModel(
      sync: syncService,
      preferredLaneId: preferredLaneId,
      embeddedInPane: embeddedInPane,
      selectedWorkspaceId: selectedWorkspaceId,
      navigationPath: navigationPath,
      selectedFileTransitionPath: selectedFileTransitionPath
    ))
  }

  nonisolated static func == (lhs: FilesRootContent, rhs: FilesRootContent) -> Bool {
    lhs.preferredLaneId == rhs.preferredLaneId
      && lhs.embeddedInPane == rhs.embeddedInPane
      && lhs.inputs == rhs.inputs
      && lhs.syncService === rhs.syncService
  }

  /// What is listed and what is open. It outlives this view.
  @StateObject var browser: FilesBrowserModel
  var treeModel: FilesTreeModel { browser.tree }
  var workspaces: [FilesWorkspace] { browser.shown.workspaces }
  var lanes: [LaneSummary] { browser.shown.lanes }
  var hasLoadedWorkspaces: Bool { browser.shown.hasLoadedWorkspaces }
  var selectedWorkspaceId: String? {
    get { browser.shown.selectedWorkspaceId }
    nonmutating set { browser.shown.selectedWorkspaceId = newValue }
  }
  var navigationPath: [FilesRoute] {
    get { browser.shown.navigationPath }
    nonmutating set { browser.shown.navigationPath = newValue }
  }
  var selectedFileTransitionPath: String? {
    get { browser.shown.selectedFileTransitionPath }
    nonmutating set { browser.shown.selectedFileTransitionPath = newValue }
  }
  @State var isSearchPresented = false
  /// Seed for the search field, set when a chat file link matched several files.
  @State var pendingSearchQuery = ""
  @State var proofResult: FilesProofResult?
  @State var proofRefresh = 0
  @State var selectedProofArtifact: FilesProofSelection?
  @State var errorMessage: String?
  @State var refreshFeedbackToken = 0
  /// Bumped when the person picks a workspace, for the haptic.
  @State var workspacePicks = 0
  @State var lastFilesLocalProjectionReload = Date.distantPast
  /// The person asked for the project's own computer again.
  @State private var isReconnecting = false

  var filesLiveReloadKey: String {
    // Another machine's lanes are read when it comes.
    let machines = inputs.liveMachineKeys.joined(separator: ",")
    return "\(inputs.scope)|\(inputs.isConnected)|\(inputs.projectHostIsLive)|\(machines)"
  }

  var filesNavigationRequestKey: String? {
    // A pane's copy must never consume a deeplink meant for the Files tab.
    embeddedInPane ? nil : inputs.requestedFilesNavigationId
  }

  var proofArtifactsReloadKey: FilesProofArtifactsReloadKey {
    FilesProofArtifactsReloadKey(
      workspace: FilesProofWorkspace(selectedWorkspace, sync: syncService),
      revision: syncService.proofArtifactsProjectionRevision,
      refresh: proofRefresh,
      reachable: syncService.laneComputerLink(selectedWorkspace?.laneId) == .up
    )
  }

  /// The tree asks its workspace's computer again once that can answer, and
  /// each time the tab is opened.
  var treeReadKey: String? {
    (selectedWorkspace?.id).map { "\($0)|\(syncService.laneComputerLink($0))" }
  }

  /// The workspace is on another computer, and that one is off.
  func isOnOfflineMachine(_ workspace: FilesWorkspace) -> Bool {
    guard !isOnWorkspaceOwner(workspace), let remote = workParseRemoteLaneId(workspace.id) else { return false }
    return inputs.offlineMachineKeys.contains(remote.machineKey)
  }

  /// The project's own computer has it: in the open folder, or in another
  /// folder of the repository there, which the same link reads.
  private func isOnWorkspaceOwner(_ workspace: FilesWorkspace) -> Bool {
    guard workspace.machineName != nil, let remote = workParseRemoteLaneId(workspace.id) else {
      return workspace.machineName == nil
    }
    return remote.machineKey == inputs.workspaceMachineKey
  }

  /// Why the workspace of an open file is not listed. Nil while it may come.
  func missingWorkspaceMessage(_ workspaceId: String) -> String? {
    guard hasLoadedWorkspaces else { return nil }
    // Another computer's workspace leaves the list only when that computer
    // says so. This one's list may still be the saved one.
    let link: LaneComputerLink = workParseRemoteLaneId(workspaceId) == nil ? syncService.laneComputerLink(nil) : .up
    switch link {
    case .up: return "The workspace for this file is no longer available."
    case .coming: return nil
    case .down: return filesMachineOfflineMessage
    }
  }

  var projectIconDataUrl: String? { inputs.projectIconDataUrl }

  /// The saved list stays, and says why it is not the computer's own. Not over
  /// a tree of another computer, which works.
  private var refreshFailure: String? {
    guard inputs.workspaceOwnerIsOffline, let workspace = selectedWorkspace, isOnWorkspaceOwner(workspace) else { return nil }
    return "Couldn’t refresh workspaces: \(workspaceMachineFailure)"
  }

  private var workspaceMachineFailure: String {
    if let error = inputs.connectionError { return error }
    let isOffline = inputs.workspaceOwnerIsOffline || inputs.connectionState.isHostUnreachable
    return "\(inputs.workspaceMachineName) \(isOffline ? "is offline" : "did not answer")"
  }

  private func retryWorkspaces(reconnects: Bool) {
    Task {
      if reconnects {
        isReconnecting = true
        await syncService.reconnectIfPossible(userInitiated: true)
        isReconnecting = false
      }
      await reload(refreshRemote: true)
    }
  }

  /// Load notices above the tree. Shared by the phone layout and the wide
  /// tree column.
  @ViewBuilder
  var filesListPreamble: some View {
    if let workspace = selectedWorkspace, isOnOfflineMachine(workspace) {
      FilesMachineOfflineBanner()
        .adeFlatRow(insets: EdgeInsets(top: 4, leading: 16, bottom: 8, trailing: 16), separator: .hidden)
    } else if let refreshFailure {
      ADEFlatInlineNotice(
        message: refreshFailure,
        retry: isReconnecting ? nil : { retryWorkspaces(reconnects: true) }
      )
      .adeFlatRow(separator: .hidden)
    } else {
      filesLoadNotices
    }
  }

  @ViewBuilder
  private var filesLoadNotices: some View {
    // Suppress connection-caused load failure banners; the top-right
    // gear dot is the single source of truth for host reachability.
    if !inputs.connectionState.isHostUnreachable,
      !inputs.suppressHydrationNotices,
      let hydrationNotice = adeVisibleHydrationNotice(
        filesStatus.inlineHydrationFailureNotice(for: .files),
        statusError: filesStatus.lastError,
        connecting: inputs.connectionState == .connecting,
        hasVisibleRows: !workspaces.isEmpty
      )
    {
      ADEFlatInlineNotice(
        notice: hydrationNotice,
        retry: { Task { await reload(refreshRemote: true) } }
      )
      .adeFlatRow(separator: .hidden)
    }
    if let errorMessage,
      filesStatus.phase == .ready,
      !inputs.connectionState.isHostUnreachable
    {
      ADENoticeCard(
        title: "Files view error",
        message: errorMessage,
        icon: "exclamationmark.triangle.fill",
        tint: ADEColor.danger,
        actionTitle: "Retry",
        action: { Task { await reload(refreshRemote: true) } }
      )
      .adeFlatRow(insets: EdgeInsets(top: 4, leading: 16, bottom: 8, trailing: 16), separator: .hidden)
    }
  }

  /// No workspace to browse: a machine is missing, or it exposes none.
  @ViewBuilder
  var filesNoWorkspaceState: some View {
    let needsPairing = !inputs.hasHostProfile
    // A computer that is off is dialed again and again behind the message.
    let isConnecting = isReconnecting || (!inputs.needsRelayAuthorization && !inputs.workspaceOwnerIsOffline
      && (inputs.connectionState == .connecting || inputs.isReachingComputer))
    if isConnecting && !needsPairing {
      ADELoadingStateView(title: "Connecting…")
        .frame(maxWidth: 520)
        .padding(24)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    } else {
      let isDisconnected = needsPairing
        || inputs.workspaceOwnerIsOffline
        || inputs.connectionState.isHostUnreachable
        || (!canUseLiveFileActions && filesStatus.phase == .disconnected)
      let state = noWorkspaceTexts(needsPairing: needsPairing, isDisconnected: isDisconnected)
      ADEEmptyStateView(
        symbol: isDisconnected ? "wifi.slash" : (state.isFailure ? "exclamationmark.triangle.fill" : "folder"),
        title: state.title,
        message: state.message,
        tint: state.isFailure ? ADEColor.warning : ADEColor.accent,
        centered: true
      ) {
        Button(state.action) {
          if needsPairing {
            syncService.settingsPresented = true
          } else {
            retryWorkspaces(reconnects: isDisconnected)
          }
        }
        .buttonStyle(ADEKitButtonStyle(prominent: true))
      }
      .frame(maxWidth: 520)
      .padding(24)
      .frame(maxWidth: .infinity, maxHeight: .infinity)
    }
  }

  private struct NoWorkspaceTexts {
    var title: String
    var message = ""
    var action: String
    var isFailure = true
  }

  private func noWorkspaceTexts(needsPairing: Bool, isDisconnected: Bool) -> NoWorkspaceTexts {
    if needsPairing {
      return NoWorkspaceTexts(
        title: "Files unavailable",
        message: "Reconnect or pair a computer in Settings to browse its files.",
        action: "Open Settings"
      )
    }
    let listFailure = errorMessage ?? filesStatus.lastError
    let failure = isDisconnected ? (inputs.connectionError ?? listFailure ?? workspaceMachineFailure) : listFailure
    if let failure {
      return NoWorkspaceTexts(title: "Couldn’t load workspaces: \(failure)", action: "Retry")
    }
    return NoWorkspaceTexts(
      title: "No workspaces",
      message: "This computer has no lane workspaces to browse yet.",
      action: "Refresh Files",
      isFailure: false
    )
  }

  @ViewBuilder
  private func filesTreeFooter(_ workspace: FilesWorkspace) -> some View {
    // Gate the very first frame of a switch, before any new load starts.
    if let result = proofResult, result.workspace == FilesProofWorkspace(workspace, sync: syncService) {
      FilesProofListSection(
        artifacts: result.artifacts,
        errorMessage: result.error,
        onRefresh: { proofRefresh &+= 1 },
        onOpenArtifact: { artifact in
          guard let owner = result.workspace.owner, proofArtifactsReloadKey.workspace == result.workspace else { return }
          selectedProofArtifact = FilesProofSelection(artifact: artifact, owner: owner)
        },
        onCopyReference: { artifact in UIPasteboard.general.string = artifact.uri }
      )
    }
  }

  private func filesTreeState(_ workspace: FilesWorkspace, failure: String?) -> some View {
    List {
      filesListPreamble
      // The banner above says why nothing is listed.
      if failure == nil || !isOnOfflineMachine(workspace) {
        filesTreeStateCard(workspace, failure: failure)
          .frame(maxWidth: 520)
          .frame(maxWidth: .infinity)
          .padding(.vertical, 16)
          .adeFlatRow(separator: .hidden)
      }
      filesTreeFooter(workspace)
    }
    .listStyle(.plain)
    .scrollContentBackground(.hidden)
    .scrollIndicators(.hidden)
    .adeScreenBackground()
    .refreshable {
      await refreshFromPullGesture()
      await treeModel.refreshVisible()
    }
  }

  private func filesTreeStateCard(_ workspace: FilesWorkspace, failure: String?) -> some View {
    let offline = failure != nil && isOnWorkspaceOwner(workspace)
      && (inputs.connectionState.isHostUnreachable || inputs.workspaceOwnerIsOffline)
    return ADEEmptyStateView(
      symbol: failure == nil ? "folder" : "exclamationmark.triangle.fill",
      title: failure == nil ? "Empty workspace" : "Couldn’t load files",
      message: offline ? "Reconnect to browse this workspace." : (failure ?? "Files you add to this workspace will appear here."),
      tint: failure == nil ? ADEColor.accent : ADEColor.warning,
      centered: true
    ) {
      Button(offline ? "Reconnect" : (failure == nil ? "Refresh" : "Retry")) {
        if offline {
          Task {
            await syncService.reconnectIfPossible(userInitiated: true)
            guard treeModel.workspaceId == workspace.id else { return }
            treeModel.retry("")
          }
        } else if failure == nil {
          Task { await treeModel.refreshVisible() }
        } else {
          treeModel.retry("")
        }
      }
      .buttonStyle(ADEKitButtonStyle(prominent: true))
    }
  }

  /// The tree's state as it is drawn. With nothing saved of a computer that is
  /// off, no skeleton stands for rows that cannot come.
  private func treePhase(_ workspace: FilesWorkspace) -> FilesTreeModel.RootPhase {
    let phase = treeModel.rootPhase
    let isOffline = isOnWorkspaceOwner(workspace) ? inputs.workspaceOwnerIsOffline : isOnOfflineMachine(workspace)
    return phase == .loading && isOffline ? .failed("") : phase
  }

  @ViewBuilder
  func filesTreeList(selectedPath: String?, onOpenFile: @escaping (String) -> Void) -> some View {
    if let workspace = selectedWorkspace {
      switch treePhase(workspace) {
      case .empty:
        filesTreeState(workspace, failure: nil)
      case .failed(let message):
        filesTreeState(workspace, failure: message)
      case .loading, .ready:
        FilesOutlineTree(
          model: treeModel,
          workspace: workspace,
          selectedPath: selectedPath,
          isLive: canUseLiveFileActions,
          onOpenFile: onOpenFile,
          onRefresh: { await refreshFromPullGesture() }
        ) {
          filesListPreamble
        } footer: {
          filesTreeFooter(workspace)
        }
      }
    } else if hasLoadedWorkspaces {
      filesNoWorkspaceState
        .adeScreenBackground()
    } else {
      // Workspaces still listing: the tree's own skeleton rows.
      List {
        ForEach(0..<8, id: \.self) { index in
          FilesTreeSkeletonRow(widthFraction: [0.42, 0.55, 0.36, 0.6, 0.48, 0.3, 0.52, 0.4][index])
            .adeFlatRow(insets: FilesOutlineTree<EmptyView, EmptyView>.rowInsets, separator: .hidden)
        }
      }
      .environment(\.defaultMinListRowHeight, 0)
      .listStyle(.plain)
      .scrollContentBackground(.hidden)
      .scrollIndicators(.hidden)
      .adeScreenBackground()
      .scrollDisabled(true)
    }
  }

  var body: some View {
    let _ = ScrollDiagnostics.shared.count(.filesBody)
    DuoLayoutSwitch { isWide in
      // Wide windows (the Duo's inner display, an iPad) put the tree beside
      // the viewer; embedded inside Work Tools uses a dedicated stack-free
      // pane body so it never creates a nested NavigationStack or Files tab bar.
      if embeddedInPane {
        filesEmbeddedPaneBody
      } else if isWide {
        duoFilesWindowBody
      } else {
        filesPhoneBody
      }
    }
    .sensoryFeedback(.selection, trigger: workspacePicks)
    .sensoryFeedback(.success, trigger: refreshFeedbackToken)
    // Opening the tab, switching projects, or coming online: paint the cached
    // workspaces first, then ask the machines.
    .activeTabTask(id: filesLiveReloadKey) { _ in await reload() }
    // Showing Files (a tab switch or a project open) checks the connection the
    // way Settings used to by accident; it never blocks the tree.
    .activeTabTask(id: inputs.scope) { _ in
      syncService.recoverConnectionsIfStale(reason: "files.appear")
    }
    .onChange(of: inputs.scope) { _, scope in
      // The tab stays mounted across a project switch: the new project's own
      // browser takes the place of the previous one's in this same frame.
      guard browser.adopt(scope: scope) else { return }
      errorMessage = nil
      proofResult = nil
      selectedProofArtifact = nil
    }
    .onActiveTabChange(synced: { syncService.knownCheckoutsScope }) { _ in browser.takeOwnIds() }
    .modifier(FilesPlaceSaver(browser: browser))
    // A projection bump (often this tab's own cache writes) re-reads the
    // phone's cache only; it never asks the machine again, so it cannot loop.
    .activeTabTask(synced: { syncService.filesProjectionRevision }) { _ in
      guard hasLoadedWorkspaces else { return }
      let elapsed = Date().timeIntervalSince(lastFilesLocalProjectionReload)
      if elapsed < 1 {
        try? await Task.sleep(for: .milliseconds(max(1, Int((1 - elapsed) * 1_000))))
        guard !Task.isCancelled else { return }
      }
      lastFilesLocalProjectionReload = Date()
      await reloadCachedWorkspaces()
    }
    // Before the frame that names the workspace: never another one's rows.
    .onActiveTabChange(of: selectedWorkspace?.id) { workspaceId in
      if treeModel.workspaceId != workspaceId { treeModel.open(workspaceId) }
      selectedProofArtifact = nil
    }
    .activeTabTask(id: treeReadKey) { _ in
      guard let workspaceId = selectedWorkspace?.id else { return }
      let link = syncService.laneComputerLink(workspaceId)
      treeModel.show(workspaceId: workspaceId, asksMachine: link == .up)
      guard link == .down else { return }
      // At launch the dial starts a moment after the first frame.
      try? await Task.sleep(for: .seconds(1))
      guard !Task.isCancelled else { return }
      treeModel.show(workspaceId: workspaceId)
    }
    .activeTabTask(id: filesNavigationRequestKey) { _ in await handleRequestedNavigation() }
    .activeTabTask(synced: { proofArtifactsReloadKey }) { key in
      guard !Task.isCancelled, proofArtifactsReloadKey == key else { return }
      if selectedProofArtifact?.owner != key.workspace?.owner { selectedProofArtifact = nil }
      await loadProofArtifacts(key)
    }
    .sheet(item: $selectedProofArtifact) { selection in
      FilesProofArtifactSheet(artifact: selection.artifact, owner: selection.owner)
        .environmentObject(syncService)
    }
    .fullScreenCover(isPresented: $isSearchPresented) {
      if let workspace = selectedWorkspace {
        FilesSearchScreen(
          workspace: workspace,
          isLive: canUseLiveFileActions,
          needsRepairing: needsRepairing,
          initialQuery: pendingSearchQuery,
          onOpenFile: { path, line in
            openFile(path, in: workspace, focusLine: line)
          }
        )
        .environmentObject(syncService)
        .onDisappear { pendingSearchQuery = "" }
      } else {
        // The workspace list emptied while search was open (e.g. a disconnect
        // reload). Never strand the user on a blank cover with no way out.
        Color.clear.onAppear { isSearchPresented = false }
      }
    }
  }

  /// Embedded inside Work Tools (Duo pane or iPhone Tools sheet): no nested
  /// NavigationStack and no Files-tab project-hub chrome. File detail replaces
  /// the tree in place with a crisp local Back-to-Files bar.
  @ViewBuilder
  private var filesEmbeddedPaneBody: some View {
    if case .editor(let workspaceId, let relativePath, let focusLine)? = navigationPath.last,
       let workspace = workspaces.first(where: { $0.id == workspaceId }) {
      VStack(spacing: 0) {
        HStack(spacing: 8) {
          Button {
            ADEHaptics.light()
            navigationPath.removeAll()
          } label: {
            HStack(spacing: 4) {
              Image(systemName: "chevron.left")
                .font(.caption.weight(.semibold))
              Text("Files")
                .font(.subheadline.weight(.medium))
            }
            .foregroundStyle(ADEColor.accentText)
            .frame(minHeight: 36)
          }
          .buttonStyle(.plain)
          .accessibilityIdentifier("WorkTools.Files.BackToTree")
          Text((relativePath as NSString).lastPathComponent)
            .font(.subheadline.weight(.semibold))
            .foregroundStyle(ADEColor.textPrimary)
            .lineLimit(1)
            .truncationMode(.middle)
          Spacer(minLength: 0)
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 6)
        .background(ADEColor.surfaceBackground.opacity(0.85))
        .overlay(alignment: .bottom) { Divider().opacity(0.45) }

        FilesDetailScreen(
          workspace: workspace,
          relativePath: relativePath,
          focusLine: focusLine,
          transitionNamespace: transitionNamespace,
          onBack: { navigationPath.removeAll() },
          navigateToDirectory: { path in
            navigationPath.removeAll()
            openDirectory(path, in: workspace)
          },
          slot: .pane,
          computerIsOff: isOnOfflineMachine(workspace)
        )
        .id("\(workspace.id)|\(relativePath)")
        .environmentObject(syncService)
      }
      .background(ADEColor.pageBackground.ignoresSafeArea())
    } else {
      filesTreeList(selectedPath: selectedFileTransitionPath) { path in
        guard let workspace = selectedWorkspace else { return }
        openFile(path, in: workspace, focusLine: nil)
      }
      .safeAreaInset(edge: .top, spacing: 0) {
        filesTreeHeaderRow(showsSearch: true)
      }
      .background(ADEColor.pageBackground.ignoresSafeArea())
    }
  }

  /// The phone layout: the tree, pushing the viewer.
  private var filesPhoneBody: some View {
    StackOpensWithPages(path: $browser.shown.navigationPath) {
      filesTreeList(selectedPath: selectedFileTransitionPath) { path in
        guard let workspace = selectedWorkspace else { return }
        openFile(path, in: workspace, focusLine: nil)
      }
      .filesTreeChrome(
        projectIconDataUrl: projectIconDataUrl,
        onBackToHub: { syncService.showProjectHub() }
      ) {
        filesTreeHeaderRow(showsSearch: true)
      }
      .navigationDestination(for: FilesRoute.self) { route in
        switch route {
        case .editor(let workspaceId, let relativePath, let focusLine):
          if let workspace = workspaces.first(where: { $0.id == workspaceId }) {
            FilesDetailScreen(
              workspace: workspace,
              relativePath: relativePath,
              focusLine: focusLine,
              transitionNamespace: transitionNamespace,
              navigateToDirectory: { path in
                openDirectory(path, in: workspace)
              },
              computerIsOff: isOnOfflineMachine(workspace)
            )
            .id("\(workspaceId)|\(relativePath)")
            .environmentObject(syncService)
          } else if let message = missingWorkspaceMessage(workspaceId) {
            ADEEmptyStateView(
              symbol: "doc.badge.questionmark",
              title: "File unavailable",
              message: message,
              centered: true
            )
            .frame(maxWidth: 520)
            .padding(24)
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .adeAtmosphericBackground(.subtle)
            .adeNavigationGlass()
          } else {
            // It lists in a moment.
            Color.clear
              .adeScreenBackground()
          }
        }
      }
    }
  }

  /// The tree's header row (workspace picker, search, ⋯). It is there before
  /// a workspace is, greyed, so the tree never moves down under it.
  func filesTreeHeaderRow(showsSearch: Bool) -> some View {
    HStack(spacing: 8) {
      FilesWorkspacePickerDropdown(
        workspaces: workspaces,
        lanes: lanes,
        selectedWorkspaceId: selectedWorkspaceBinding,
        workspaceMachineKey: syncService.workspaceMachineKey,
        offlineMachineKeys: Set(inputs.offlineMachineKeys),
        cloudLanesAtRest: { cloudLanesAtRest() }
      )
      .disabled(workspaces.isEmpty)
      .overlay(ADEKitRim(
        shape: RoundedRectangle(cornerRadius: 12, style: .continuous),
        tint: canUseLiveFileActions || workspaces.isEmpty ? ADEColor.accent : ADEColor.warning
      ))
      if showsSearch {
        Button(action: presentSearch) {
          Image(systemName: "magnifyingglass")
            .font(.system(size: 17, weight: .medium))
            .foregroundStyle(ADEColor.textPrimary)
            .frame(width: 44, height: 44)
            .contentShape(Rectangle())
        }
        .buttonStyle(ADEPressableCardStyle())
        .disabled(!canUseLiveFileActions || workspaces.isEmpty)
        .accessibilityLabel("Search files")
      }
      WorkHeaderOverflowMenu(
        showsLinear: false,
        showsCursorCloud: false,
        actions: WorkRootHeaderActions(
          onOpenActivity: { syncService.attentionDrawerPresented = true },
          onOpenSettings: { syncService.settingsPresented = true }
        )
      )
    }
    .padding(.horizontal, 16)
    .padding(.bottom, 8)
    // Flat, the list's own color, out under the bar and any side rail.
    .background(ADEColor.pageBackground.ignoresSafeArea(edges: [.top, .horizontal]))
  }

  func presentSearch() {
    // A manual open always starts from an empty field; only a chat file link
    // seeds one.
    pendingSearchQuery = ""
    isSearchPresented = true
  }
}

/// Where the browser was left is saved when it leaves the screen: a scroll or
/// an opened folder is no reason to write.
private struct FilesPlaceSaver: ViewModifier {
  let browser: FilesBrowserModel
  @Environment(\.tabIsActive) private var tabIsActive
  @Environment(\.scenePhase) private var scenePhase

  func body(content: Content) -> some View {
    content
      .onChange(of: scenePhase) { _, phase in
        if phase != .active { browser.saveRoute() }
      }
      .onChange(of: tabIsActive) { _, isActive in
        if !isActive { browser.saveRoute() }
      }
  }
}

/// The desktop's words over the files of another computer that is off.
let filesMachineOfflineMessage = "This machine is offline, so its files can’t be opened."

struct FilesMachineOfflineBanner: View {
  var body: some View {
    FilesCompactBanner(
      symbol: "wifi.slash",
      tint: ADEColor.warning,
      title: filesMachineOfflineMessage,
      actionTitle: nil,
      onAction: nil
    )
  }
}

extension View {
  /// The Files tree's header, Work's and Lanes' grammar: ‹ project logo and
  /// "Files" in the bar, the header row (picker, search, ⋯) under it.
  func filesTreeChrome<Row: View>(
    projectIconDataUrl: String?,
    onBackToHub: @escaping () -> Void,
    @ViewBuilder row: () -> Row
  ) -> some View {
    safeAreaInset(edge: .top, spacing: 0) { row() }
      // The viewer hides the bar held landscape on a phone; coming back,
      // the tree asks for it again (SwiftUI kept it hidden after the pop).
      .toolbar(.visible, for: .navigationBar)
      .navigationTitle("")
      .navigationBarTitleDisplayMode(.inline)
      .toolbar {
        ToolbarItem(placement: .topBarLeading) {
          HStack(spacing: 6) {
            WorkHeaderProjectButton(iconDataUrl: projectIconDataUrl, action: onBackToHub)
            Text("Files")
              .font(.system(size: 22, weight: .heavy, design: .rounded))
              .foregroundStyle(ADEColor.textPrimary)
              .lineLimit(1)
              .fixedSize()
              .accessibilityAddTraits(.isHeader)
          }
          .padding(.horizontal, 4)
        }
        .sharedBackgroundVisibility(.hidden)
      }
  }
}
