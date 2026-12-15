import SwiftUI
import UIKit

struct FilesProofArtifactsReloadKey: Hashable {
  let workspaceId: String?
  let revision: Int
}

/// Every `SyncService` value the Files browser draws from or keys work on.
/// `FilesRootContent` re-renders for nothing else the service publishes, so a
/// value its body (or a helper the body calls) reads must be here too. While
/// the tab is hidden only the project and the deep link are tracked.
struct FilesRootInputs: Equatable {
  var activeProjectId: String?
  var requestedFilesNavigationId: String?
  // Tracked only while the browser is on screen.
  var connectionState: RemoteConnectionState = .disconnected
  var projectHostIsLive = false
  var suppressHydrationNotices = false
  var filesStatus = SyncDomainStatus.disconnected
  var filesProjectionRevision = 0
  var proofArtifactsProjectionRevision = 0
  var projectIconDataUrl: String?
  var hasHostProfile = false
  var needsRelayAuthorization = false
  /// Another computer's workspace is usable while that computer is live
  /// (`canUseLiveFileActions`).
  var liveMachineKeys: [String] = []

  @MainActor
  init(_ sync: SyncService, isActive: Bool) {
    activeProjectId = sync.activeProjectId
    requestedFilesNavigationId = sync.requestedFilesNavigation?.id
    guard isActive else { return }
    connectionState = sync.connectionState
    projectHostIsLive = sync.projectHostIsLive
    suppressHydrationNotices = sync.shouldSuppressDomainHydrationNotices
    filesStatus = sync.status(for: .files)
    filesProjectionRevision = sync.filesProjectionRevision
    proofArtifactsProjectionRevision = sync.proofArtifactsProjectionRevision
    projectIconDataUrl = sync.projects.first { $0.id == sync.activeProjectId }?.iconDataUrl
    hasHostProfile = sync.activeHostProfile != nil
    needsRelayAuthorization = sync.relayAuthorizationRequirement != nil
    liveMachineKeys = sync.machineFleet?.liveMachineKeys ?? []
  }
}

/// The Files browser: a thin shell over `FilesRootInputs`; the screen behind
/// it is `.equatable()` on them (the Work tab's pattern).
struct FilesRootScreen: View {
  @ObservedObject private var syncPublishes = SyncMenuSafePublisher.shared
  private let isTabActive: Bool
  private let preferredLaneId: String?
  private let embeddedInPane: Bool
  // Where a fixture opens the browser; read once, when it first mounts.
  private let initialWorkspaceId: String?
  private let initialNavigationPath: [FilesRoute]
  private let initialTransitionPath: String?

  init(
    isTabActive: Bool = true,
    preferredLaneId: String? = nil,
    embeddedInPane: Bool = false,
    selectedWorkspaceId: String? = nil,
    navigationPath: [FilesRoute] = [],
    selectedFileTransitionPath: String? = nil
  ) {
    self.isTabActive = isTabActive
    self.preferredLaneId = preferredLaneId
    self.embeddedInPane = embeddedInPane
    initialWorkspaceId = selectedWorkspaceId
    initialNavigationPath = navigationPath
    initialTransitionPath = selectedFileTransitionPath
  }

  var body: some View {
    let syncService = syncPublishes.service
    FilesRootContent(
      syncService: syncService,
      inputs: FilesRootInputs(syncService, isActive: isTabActive),
      isTabActive: isTabActive,
      preferredLaneId: preferredLaneId,
      embeddedInPane: embeddedInPane,
      selectedWorkspaceId: initialWorkspaceId,
      navigationPath: initialNavigationPath,
      selectedFileTransitionPath: initialTransitionPath
    )
    .equatable()
  }
}

struct FilesRootContent: View, Equatable {
  @Environment(\.accessibilityReduceMotion) var reduceMotion
  @Environment(\.duoLayout) var duoLayout
  /// Deliberately not observed: what the body reads from it is in `inputs`.
  let syncService: SyncService
  let inputs: FilesRootInputs
  @Namespace var fileTransitionNamespace
  let isTabActive: Bool
  /// Set by the Work tools pane: the same browser, scoped to a chat's lane
  /// workspace, in one column with no claim on the Files tab's deeplinks.
  let preferredLaneId: String?
  let embeddedInPane: Bool

  init(
    syncService: SyncService,
    inputs: FilesRootInputs,
    isTabActive: Bool,
    preferredLaneId: String?,
    embeddedInPane: Bool,
    selectedWorkspaceId: String?,
    navigationPath: [FilesRoute],
    selectedFileTransitionPath: String?
  ) {
    self.syncService = syncService
    self.inputs = inputs
    self.isTabActive = isTabActive
    self.preferredLaneId = preferredLaneId
    self.embeddedInPane = embeddedInPane
    _selectedWorkspaceId = State(initialValue: selectedWorkspaceId)
    _navigationPath = State(initialValue: navigationPath)
    _selectedFileTransitionPath = State(initialValue: selectedFileTransitionPath)
  }

  nonisolated static func == (lhs: FilesRootContent, rhs: FilesRootContent) -> Bool {
    lhs.isTabActive == rhs.isTabActive
      && lhs.preferredLaneId == rhs.preferredLaneId
      && lhs.embeddedInPane == rhs.embeddedInPane
      && lhs.inputs == rhs.inputs
      && lhs.syncService === rhs.syncService
  }

  @StateObject var treeModel = FilesTreeModel()
  @State var workspaces: [FilesWorkspace] = []
  @State var lanes: [LaneSummary] = []
  /// This machine's workspaces and lanes, and the other live machines', kept
  /// apart so a cached repaint never drops the other machines' rows.
  @State var localWorkspaces: [FilesWorkspace] = []
  @State var localLanes: [LaneSummary] = []
  @State var remoteWorkspaces: [FilesWorkspace] = []
  @State var remoteLanes: [LaneSummary] = []
  @State var selectedWorkspaceId: String?
  @State var isSearchPresented = false
  /// Seed for the search field, set when a chat file link matched several files.
  @State var pendingSearchQuery = ""
  @State var proofArtifacts: [ComputerUseArtifactSummary] = []
  @State var proofErrorMessage: String?
  @State var selectedProofArtifact: ComputerUseArtifactSummary?
  @State var errorMessage: String?
  @State var navigationPath: [FilesRoute] = []
  @State var refreshFeedbackToken = 0
  @State var selectedFileTransitionPath: String?
  @State var lastFilesLocalProjectionReload = Date.distantPast
  @State var lastHandledProofArtifactsReloadKey: FilesProofArtifactsReloadKey?
  @State var suppressNextWorkspaceNavigationReset = false
  @State var hasLoadedWorkspaces = false

  var filesLiveReloadKey: String? {
    guard isTabActive else { return nil }
    return "\(syncService.activeProjectId ?? "")|\(syncService.connectionState == .connected)|\(syncService.projectHostIsLive)"
  }

  var filesProjectionReloadKey: Int? {
    isTabActive ? syncService.filesProjectionRevision : nil
  }

  var filesNavigationRequestKey: String? {
    // A pane's copy must never consume a deeplink meant for the Files tab.
    guard isTabActive, !embeddedInPane else { return nil }
    return syncService.requestedFilesNavigation?.id
  }

  var proofArtifactsReloadKey: FilesProofArtifactsReloadKey? {
    isTabActive
      ? FilesProofArtifactsReloadKey(workspaceId: selectedWorkspaceId, revision: syncService.proofArtifactsProjectionRevision)
      : nil
  }

  /// The tree shows the selected workspace while the tab is open; re-opening
  /// the tab re-lists what is visible.
  var treeKey: String? {
    isTabActive ? selectedWorkspace?.id : nil
  }

  var projectIconDataUrl: String? {
    syncService.projects.first { $0.id == syncService.activeProjectId }?.iconDataUrl
  }

  /// Load notices above the tree. Shared by the phone layout and the wide
  /// tree column.
  @ViewBuilder
  var filesListPreamble: some View {
    // Suppress connection-caused load failure banners; the top-right
    // gear dot is the single source of truth for host reachability.
    if !syncService.connectionState.isHostUnreachable,
      !syncService.shouldSuppressDomainHydrationNotices,
      let hydrationNotice = adeVisibleHydrationNotice(
        filesStatus.inlineHydrationFailureNotice(for: .files),
        statusError: filesStatus.lastError,
        connecting: syncService.connectionState == .connecting,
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
      !syncService.connectionState.isHostUnreachable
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
    let needsPairing = syncService.activeHostProfile == nil
    let isConnecting = syncService.connectionState == .connecting
      && syncService.relayAuthorizationRequirement == nil
    if isConnecting && !needsPairing {
      ADELoadingStateView(title: "Connecting…")
        .frame(maxWidth: 520)
        .padding(24)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    } else {
      let isDisconnected = needsPairing
        || syncService.connectionState.isHostUnreachable
        || (!canUseLiveFileActions && filesStatus.phase == .disconnected)
      let failure = errorMessage ?? filesStatus.lastError
      let actionTitle = needsPairing ? "Open Settings" : (isDisconnected ? "Reconnect" : "Refresh Files")
      ADEEmptyStateView(
        symbol: isDisconnected ? "wifi.slash" : (failure == nil ? "folder" : "exclamationmark.triangle.fill"),
        title: isDisconnected ? "Files unavailable" : (failure == nil ? "No workspaces" : "Couldn’t load workspaces"),
        message: isDisconnected
          ? "Reconnect or pair a computer in Settings to browse its files."
          : (failure ?? "This computer has no lane workspaces to browse yet."),
        tint: isDisconnected || failure != nil ? ADEColor.warning : ADEColor.accent,
        centered: true
      ) {
        Button(actionTitle) {
          if needsPairing {
            syncService.settingsPresented = true
          } else {
            Task {
              if isDisconnected { await syncService.reconnectIfPossible(userInitiated: true) }
              await reload(refreshRemote: true)
            }
          }
        }
        .buttonStyle(ADEKitButtonStyle(prominent: true))
      }
      .frame(maxWidth: 520)
      .padding(24)
      .frame(maxWidth: .infinity, maxHeight: .infinity)
    }
  }

  @ViewBuilder
  private func filesTreeFooter(_ workspace: FilesWorkspace) -> some View {
    if workspace.laneId != nil {
      FilesProofListSection(
        artifacts: proofArtifacts,
        errorMessage: proofErrorMessage,
        onRefresh: { Task { await loadProofArtifacts() } },
        onOpenArtifact: { artifact in selectedProofArtifact = artifact },
        onCopyReference: { artifact in UIPasteboard.general.string = artifact.uri }
      )
    }
  }

  private func filesTreeState(_ workspace: FilesWorkspace, failure: String?) -> some View {
    let offline = failure != nil && workspace.machineName == nil && syncService.connectionState.isHostUnreachable
    return List {
      filesListPreamble
      ADEEmptyStateView(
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
      .frame(maxWidth: 520)
      .frame(maxWidth: .infinity)
      .padding(.vertical, 16)
      .adeFlatRow(separator: .hidden)
      filesTreeFooter(workspace)
    }
    .listStyle(.plain)
    .scrollContentBackground(.hidden)
    .adeScreenBackground()
    .refreshable {
      await refreshFromPullGesture()
      await treeModel.refreshVisible()
    }
  }

  @ViewBuilder
  func filesTreeList(selectedPath: String?, onOpenFile: @escaping (String) -> Void) -> some View {
    if let workspace = selectedWorkspace {
      switch treeModel.rootPhase {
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
      .adeScreenBackground()
      .scrollDisabled(true)
    }
  }

  var body: some View {
    let _ = ScrollDiagnostics.shared.count(.filesBody)
    Group {
      // Wide windows (the Duo's inner display, an iPad) put the tree beside
      // the viewer; embedded inside Work Tools uses a dedicated stack-free
      // pane body so it never creates a nested NavigationStack or Files tab bar.
      if embeddedInPane {
        filesEmbeddedPaneBody
      } else if duoLayout.isWide {
        duoFilesWindowBody
      } else {
        filesPhoneBody
      }
    }
    .sensoryFeedback(.selection, trigger: selectedWorkspaceId)
    .sensoryFeedback(.success, trigger: refreshFeedbackToken)
    // Opening the tab, switching projects, or coming online: paint the cached
    // workspaces first, then ask the machines.
    .task(id: filesLiveReloadKey) {
      guard filesLiveReloadKey != nil else { return }
      await reload()
    }
    // Showing Files (a tab switch or a project open) checks the connection the
    // way Settings used to by accident; it never blocks the tree.
    .task(id: "\(isTabActive)|\(syncService.activeProjectId ?? "")") {
      guard isTabActive else { return }
      syncService.recoverConnectionsIfStale(reason: "files.appear")
    }
    .onChange(of: syncService.activeProjectId) { _, _ in
      localWorkspaces = []
      localLanes = []
      remoteWorkspaces = []
      remoteLanes = []
      workspaces = []
      lanes = []
      selectedWorkspaceId = nil
      hasLoadedWorkspaces = false
      errorMessage = nil
      navigationPath = []
    }
    // A projection bump (often this tab's own cache writes) re-reads the
    // phone's cache only; it never asks the machine again, so it cannot loop.
    .task(id: filesProjectionReloadKey) {
      guard filesProjectionReloadKey != nil, hasLoadedWorkspaces else { return }
      let elapsed = Date().timeIntervalSince(lastFilesLocalProjectionReload)
      if elapsed < 1 {
        try? await Task.sleep(for: .milliseconds(max(1, Int((1 - elapsed) * 1_000))))
        guard !Task.isCancelled else { return }
      }
      lastFilesLocalProjectionReload = Date()
      await reloadCachedWorkspaces()
    }
    .task(id: treeKey) {
      treeModel.attach(syncService)
      guard let treeKey else { return }
      treeModel.show(workspaceId: treeKey, refresh: true)
      // The open file's folders stay expanded (a restored or folded window).
      if case .editor(let workspaceId, let path, _)? = navigationPath.last, workspaceId == treeKey {
        treeModel.reveal(path, isDirectory: false, in: workspaceId)
      }
    }
    .task(id: filesNavigationRequestKey) {
      guard filesNavigationRequestKey != nil else { return }
      await handleRequestedNavigation()
    }
    .task(id: proofArtifactsReloadKey) {
      guard let key = proofArtifactsReloadKey else { return }
      guard lastHandledProofArtifactsReloadKey != key else { return }
      await loadProofArtifacts()
      guard !Task.isCancelled else { return }
      lastHandledProofArtifactsReloadKey = key
    }
    .onChange(of: selectedWorkspaceId) { _, _ in
      if suppressNextWorkspaceNavigationReset {
        suppressNextWorkspaceNavigationReset = false
        return
      }
      if !navigationPath.isEmpty {
        navigationPath = []
      }
    }
    .sheet(item: $selectedProofArtifact) { artifact in
      FilesProofArtifactSheet(artifact: artifact)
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
          }
        )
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
    NavigationStack(path: $navigationPath) {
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
              }
            )
            .environmentObject(syncService)
          } else {
            ADEEmptyStateView(
              symbol: "doc.badge.questionmark",
              title: "File unavailable",
              message: "The workspace for this file is no longer available.",
              centered: true
            )
            .frame(maxWidth: 520)
            .padding(24)
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .adeAtmosphericBackground(.subtle)
            .adeNavigationGlass()
          }
        }
      }
    }
  }

  /// The tree's header row (workspace picker, search, ⋯), or nothing while
  /// no workspace is listed.
  @ViewBuilder
  func filesTreeHeaderRow(showsSearch: Bool) -> some View {
    if !workspaces.isEmpty {
      HStack(spacing: 8) {
        FilesWorkspacePickerDropdown(
          workspaces: workspaces,
          lanes: lanes,
          selectedWorkspaceId: selectedWorkspaceBinding,
          isLive: canUseLiveFileActions
        )
        .overlay(ADEKitRim(
          shape: RoundedRectangle(cornerRadius: 12, style: .continuous),
          tint: canUseLiveFileActions ? ADEColor.accent : ADEColor.warning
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
          .disabled(!canUseLiveFileActions)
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
  }

  func presentSearch() {
    // A manual open always starts from an empty field; only a chat file link
    // seeds one.
    pendingSearchQuery = ""
    isSearchPresented = true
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
