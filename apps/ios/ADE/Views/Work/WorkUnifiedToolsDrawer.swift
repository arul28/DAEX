import OSLog
import SwiftUI

private let workToolsDrawerLog = Logger(subsystem: "com.ade.ios", category: "WorkToolsDrawer")

// MARK: - Target Lane Resolution (Prevents Local Video Bleed on Remote Picks)

/// Resolved streaming target for a device tab inside `WorkUnifiedToolsDrawer`.
enum WorkDrawerTargetResolution: Equatable {
  /// Ready to poll and render video from this lane id (local or registered remote copy).
  case lane(String)
  /// A different remote machine is chosen, but it has no remote work copy lane
  /// registered yet; render an explicit waiting state instead of local video.
  case pendingRemote(machineName: String)
}

@MainActor
private func workDrawerResolveTarget(
  kind: WorkDeviceKind,
  chosen: WorkDeviceSourceChoice?,
  chatLaneId: String,
  sessionId: String,
  remoteDevices: [WorkRemoteWorkDevice],
  syncService: SyncService
) -> WorkDrawerTargetResolution {
  guard case .machine(let machineKey, let label, _)? = chosen else {
    return .lane(chatLaneId)
  }
  let lowered = machineKey.lowercased()
  // Check whether the chosen key is the chat's own machine.
  let options = syncService.workToolMachineOptions(
    for: kind,
    sessionId: sessionId,
    laneId: chatLaneId,
    remoteDevices: remoteDevices,
    chosen: chosen
  )
  if let matched = options.first(where: { $0.key.lowercased() == lowered }) {
    if matched.isChat {
      return .lane(chatLaneId)
    }
    if let dev = remoteDevices.first(where: { $0.machineKey.lowercased() == lowered }),
       let remoteLane = syncService.registerRemoteWorkCopyLane(dev),
       !remoteLane.isEmpty {
      return .lane(remoteLane)
    }
    return .pendingRemote(machineName: matched.name)
  }
  if let dev = remoteDevices.first(where: { $0.machineKey.lowercased() == lowered }),
     let remoteLane = syncService.registerRemoteWorkCopyLane(dev),
     !remoteLane.isEmpty {
    return .lane(remoteLane)
  }
  let fallbackName = label.trimmingCharacters(in: .whitespacesAndNewlines)
  return .pendingRemote(machineName: fallbackName.isEmpty ? machineKey : fallbackName)
}

// MARK: - Unified Work Tools Drawer (Desktop WorkToolPicker Grid + Live Tool Tabs)

struct WorkUnifiedToolsDrawer: View {
  let laneId: String
  let sessionId: String
  let lanes: [LaneSummary]
  let artifacts: [ComputerUseArtifactSummary]
  let transcript: [WorkChatEnvelope]
  @Binding var artifactContent: [String: WorkLoadedArtifactContent]
  let artifactRefreshInFlight: Bool
  let artifactRefreshError: String?
  let onRefreshArtifacts: @MainActor () async -> Void
  let onLoadArtifact: WorkArtifactLoader
  let remoteDevices: [WorkRemoteWorkDevice]
  let livePillStore: WorkNowLivePillStore
  var isChatTurnRunning: Bool = false
  /// Nil opens Desktop's vibrant 2-column Bento Tool Grid; non-nil opens directly into that tab.
  let initialTab: WorkUnifiedToolTab?
  let onOpenLiveStage: (LiveStage.Seed, String) -> Void
  let onAskAgent: (String) -> Void

  @ObservedObject private var syncPublishes = SyncMenuSafePublisher.shared
  @ObservedObject private var pillStoreObserver: WorkNowLivePillStore
  @Environment(\.dismiss) private var dismiss
  @State private var activeTab: WorkUnifiedToolTab?

  private var syncService: SyncService { syncPublishes.service }

  init(
    laneId: String,
    sessionId: String,
    lanes: [LaneSummary],
    artifacts: [ComputerUseArtifactSummary],
    transcript: [WorkChatEnvelope],
    artifactContent: Binding<[String: WorkLoadedArtifactContent]>,
    artifactRefreshInFlight: Bool,
    artifactRefreshError: String?,
    onRefreshArtifacts: @escaping @MainActor () async -> Void,
    onLoadArtifact: @escaping WorkArtifactLoader,
    remoteDevices: [WorkRemoteWorkDevice],
    livePillStore: WorkNowLivePillStore,
    isChatTurnRunning: Bool = false,
    initialTab: WorkUnifiedToolTab?,
    onOpenLiveStage: @escaping (LiveStage.Seed, String) -> Void,
    onAskAgent: @escaping (String) -> Void
  ) {
    self.laneId = laneId
    self.sessionId = sessionId
    self.lanes = lanes
    self.artifacts = artifacts
    self.transcript = transcript
    _artifactContent = artifactContent
    self.artifactRefreshInFlight = artifactRefreshInFlight
    self.artifactRefreshError = artifactRefreshError
    self.onRefreshArtifacts = onRefreshArtifacts
    self.onLoadArtifact = onLoadArtifact
    self.remoteDevices = remoteDevices
    self.livePillStore = livePillStore
    _pillStoreObserver = ObservedObject(wrappedValue: livePillStore)
    self.isChatTurnRunning = isChatTurnRunning
    self.initialTab = initialTab
    _activeTab = State(initialValue: initialTab)
    self.onOpenLiveStage = onOpenLiveStage
    self.onAskAgent = onAskAgent
  }

  private var selectedTabBinding: Binding<WorkUnifiedToolTab> {
    Binding(
      get: { activeTab ?? .ios },
      set: { activeTab = $0 }
    )
  }

  var body: some View {
    NavigationStack {
      ZStack {
        WorkToolsPickerBackdropView()

        if let tab = activeTab {
          VStack(spacing: 0) {
            WorkToolsTabStrip(
              selectedTab: selectedTabBinding,
              activeTabs: pillStoreObserver.snapshot.activeToolTabs,
              proofCount: artifacts.count,
              onShowGrid: {
                withAnimation(.snappy(duration: 0.24)) {
                  activeTab = nil
                }
              }
            )
            // Strictly lazy-mounted: ONLY the active tool tab exists in the
            // view hierarchy. Switching tabs or returning to the Bento grid
            // immediately cancels polls and tears down live WebViews/sockets.
            activeTabContent(tab)
              .id(tab)
              .frame(maxWidth: .infinity, maxHeight: .infinity)
          }
          .transition(.opacity)
        } else {
          WorkToolsPickerGridView(
            laneId: laneId,
            sessionId: sessionId,
            lanes: lanes,
            proofCount: artifacts.count,
            snapshot: pillStoreObserver.snapshot,
            machineName: syncService.laneMachineName(laneId: laneId),
            onPickTab: { picked in
              withAnimation(.snappy(duration: 0.24)) {
                activeTab = picked
              }
            },
            onLaunchLiveStream: { item in
              openLiveStreamFromGrid(item)
            }
          )
          .transition(.opacity)
        }
      }
      .navigationTitle(activeTab?.title ?? "Tools")
      .navigationBarTitleDisplayMode(.inline)
      .toolbar {
        ToolbarItem(placement: .topBarTrailing) {
          Button(role: .close) { dismiss() }
            .accessibilityLabel("Close Tools")
            .accessibilityIdentifier("WorkToolsDrawer.Close")
        }
      }
    }
    .accessibilityIdentifier("WorkToolsDrawer")
  }

  private func openLiveStreamFromGrid(_ item: WorkNowLiveStreamItem) {
    dismiss()
    switch item.kind {
    case .simulator(let targetLane, _):
      onOpenLiveStage(.simulator(nil), targetLane.isEmpty ? laneId : targetLane)
    case .android(let targetLane, _):
      onOpenLiveStage(.android(nil), targetLane.isEmpty ? laneId : targetLane)
    case .macDesktop(let targetLane, _, _):
      onOpenLiveStage(.macDesktop(nil), targetLane.isEmpty ? laneId : targetLane)
    case .appControl(let targetLane):
      onOpenLiveStage(.appControl(nil), targetLane.isEmpty ? laneId : targetLane)
    case .cloudIphone:
      onOpenLiveStage(.cloudIphone(CloudIphoneLiveStore.shared.latestStatus), laneId)
    }
  }

  @ViewBuilder
  private func activeTabContent(_ tab: WorkUnifiedToolTab) -> some View {
    switch tab {
    case .git:
      WorkDrawerGitTabView(laneId: laneId, lanes: lanes)
    case .files:
      FilesRootScreen(isTabActive: true, preferredLaneId: laneId.isEmpty ? nil : laneId, embeddedInPane: true)
    case .proof:
      WorkProofSheet(
        artifacts: artifacts,
        transcript: transcript,
        artifactContent: $artifactContent,
        isRefreshing: artifactRefreshInFlight,
        refreshError: artifactRefreshError,
        onRefresh: onRefreshArtifacts,
        onLoadArtifact: onLoadArtifact,
        embedded: true
      )
    case .ios:
      WorkIosDeviceToolTabView(
        laneId: laneId,
        sessionId: sessionId,
        remoteDevices: remoteDevices,
        liveStreamHint: pillStoreObserver.snapshot.streams.first(where: { $0.unifiedTab == .ios }),
        isChatTurnRunning: isChatTurnRunning,
        onOpenLiveStage: { seed, targetLane in
          dismiss()
          onOpenLiveStage(seed, targetLane)
        },
        onAskAgent: { message in
          dismiss()
          onAskAgent(message)
        }
      )
    case .android:
      WorkAndroidDeviceToolTabView(
        laneId: laneId,
        sessionId: sessionId,
        remoteDevices: remoteDevices,
        liveStreamHint: pillStoreObserver.snapshot.streams.first(where: { $0.unifiedTab == .android }),
        isChatTurnRunning: isChatTurnRunning,
        onOpenLiveStage: { seed, targetLane in
          dismiss()
          onOpenLiveStage(seed, targetLane)
        },
        onAskAgent: { message in
          dismiss()
          onAskAgent(message)
        }
      )
    case .desktop:
      WorkDesktopDeviceToolTabView(
        laneId: laneId,
        sessionId: sessionId,
        remoteDevices: remoteDevices,
        liveStreamHint: pillStoreObserver.snapshot.streams.first(where: { $0.unifiedTab == .desktop }),
        isChatTurnRunning: isChatTurnRunning,
        onOpenLiveStage: { seed, targetLane in
          dismiss()
          onOpenLiveStage(seed, targetLane)
        },
        onAskAgent: { message in
          dismiss()
          onAskAgent(message)
        }
      )
    case .browser:
      WorkToolsSheet(laneId: laneId, tool: .browser, embedded: true)
    case .appControl:
      WorkAppControlDeviceToolTabView(
        laneId: laneId,
        sessionId: sessionId,
        remoteDevices: remoteDevices,
        liveStreamHint: pillStoreObserver.snapshot.streams.first(where: { $0.unifiedTab == .appControl }),
        isChatTurnRunning: isChatTurnRunning,
        onOpenLiveStage: { seed, targetLane in
          dismiss()
          onOpenLiveStage(seed, targetLane)
        },
        onAskAgent: { message in
          dismiss()
          onAskAgent(message)
        }
      )
    }
  }
}

// MARK: - Device Tool Tabs (Source Switcher + Live Embedded Cinema Stage)

/// iOS tab inside the Unified Work Tools Drawer & Duo pane:
/// Unified Source Switcher (Local Mac Simulator · Remote Mac Simulators · DAEX Cloud iPhone)
/// + LIVE EMBEDDED DEVICE STAGE right inside the drawer + one-tap expand to full-screen `LiveStage`.
struct WorkIosDeviceToolTabView: View {
  let laneId: String
  let sessionId: String
  let remoteDevices: [WorkRemoteWorkDevice]
  var liveStreamHint: WorkNowLiveStreamItem? = nil
  var isChatTurnRunning: Bool = false
  let onOpenLiveStage: (LiveStage.Seed, String) -> Void
  let onAskAgent: (String) -> Void

  @ObservedObject private var syncPublishes = SyncMenuSafePublisher.shared
  @ObservedObject private var sourcesStore = WorkChatDeviceSourcesStore.shared
  @ObservedObject private var accountStore = AccountCloudStore.shared
  @Environment(\.scenePhase) private var scenePhase

  @State private var appleStatus: AppleDeviceStatus?
  @State private var appleStatusLaneId: String = ""
  @State private var cloudStatus: CloudIphoneStatus?
  @State private var loading = true
  @State private var startingCloud = false
  @State private var actionError: String?

  private var syncService: SyncService { syncPublishes.service }
  private var chosen: WorkDeviceSourceChoice? { sourcesStore.choice(for: .ios, sessionId: sessionId) }
  private var isCloudSelected: Bool { chosen?.isCloud == true }
  private var targetResolution: WorkDrawerTargetResolution {
    workDrawerResolveTarget(
      kind: .ios,
      chosen: chosen,
      chatLaneId: laneId,
      sessionId: sessionId,
      remoteDevices: remoteDevices,
      syncService: syncService
    )
  }

  private var pollKey: String {
    guard scenePhase == .active else { return "inactive" }
    if isCloudSelected { return "\(sessionId)|cloud" }
    switch targetResolution {
    case .lane(let targetLane): return "\(sessionId)|sim|\(targetLane)"
    case .pendingRemote(let name): return "\(sessionId)|pending|\(name)"
    }
  }

  private func hintMatchesTarget(_ targetLane: String) -> String? {
    guard case .simulator(let hintLane, _) = liveStreamHint?.kind else { return nil }
    let resolvedHint = hintLane.isEmpty ? laneId : hintLane
    return resolvedHint == targetLane ? liveStreamHint?.title : nil
  }

  private var cloudAgentActivity: String? {
    guard cloudStatus?.isReady == true else { return nil }
    if isChatTurnRunning { return "Using \(Brand.cloudName) iPhone" }
    if cloudStatus?.chatSessionId == sessionId, let lastMs = cloudStatus?.lastActivityAt, lastMs > 0 {
      let ageSec = Date().timeIntervalSince1970 - (lastMs / 1000.0)
      if ageSec >= 0 && ageSec < 25 { return "Using \(Brand.cloudName) iPhone" }
    }
    return nil
  }

  private var resolvedAgentActivity: String? {
    if isCloudSelected { return cloudAgentActivity }
    if let owner = appleDeviceOwnerLabel(appleStatus?.owner) {
      return "Using simulator (\(owner))"
    }
    if case .lane(let targetLane) = targetResolution,
       hintMatchesTarget(targetLane) != nil,
       liveStreamHint?.isAgentActive == true {
      return "Using simulator"
    }
    return nil
  }

  private var resolvedDeviceLabel: String? {
    if isCloudSelected {
      return cloudIphoneDeviceName(cloudStatus?.phone?.device)
    }
    switch targetResolution {
    case .lane(let targetLane):
      return appleDeviceRunningName(appleStatus) ?? hintMatchesTarget(targetLane)
    case .pendingRemote(let name):
      return name
    }
  }

  private var canExpandToLiveStage: Bool {
    if isCloudSelected { return cloudStatus?.isReady == true }
    if case .lane = targetResolution { return true }
    return false
  }

  var body: some View {
    VStack(spacing: 0) {
      WorkDrawerDeviceHeaderBar(
        kind: .ios,
        sessionId: sessionId,
        laneId: laneId,
        agentActivity: resolvedAgentActivity,
        deviceLabel: resolvedDeviceLabel,
        remoteDevices: remoteDevices,
        accentColor: WorkUnifiedToolTab.ios.accentColor,
        showExpand: canExpandToLiveStage,
        onExpand: {
          if isCloudSelected {
            onOpenLiveStage(.cloudIphone(cloudStatus), laneId)
          } else if case .lane(let targetLane) = targetResolution {
            onOpenLiveStage(.simulator(appleStatus), targetLane)
          }
        },
        onSwitchSource: { _ in
          actionError = nil
        },
        onAskAgent: onAskAgent
      )

      if let actionError {
        ADESettingsNotice(message: actionError, tone: .warn)
          .padding(.horizontal, 12)
          .padding(.bottom, 6)
      }

      if isCloudSelected {
        cloudIphoneStage
      } else {
        simulatorStage
      }
    }
    .task(id: pollKey) {
      guard scenePhase == .active else { return }
      let nextLane: String = {
        if isCloudSelected { return "cloud" }
        if case .lane(let targetLane) = targetResolution { return targetLane }
        return ""
      }()
      if nextLane != appleStatusLaneId {
        appleStatus = nil
        appleStatusLaneId = nextLane
        loading = true
      }
      await refresh()
      while !Task.isCancelled {
        try? await Task.sleep(for: .seconds(isCloudSelected ? 10 : 5))
        guard !Task.isCancelled else { return }
        await refresh()
      }
    }
  }

  /// Embedded live simulator floating cleanly over the violet-indigo mesh backdrop (no black border!).
  @ViewBuilder
  private var simulatorStage: some View {
    switch targetResolution {
    case .pendingRemote(let machineName):
      WorkDrawerEmptyDeviceStage(
        tab: .ios,
        title: "Source set to \(machineName)",
        subtitle: "No simulator is running on \(machineName) for this chat yet. Ask the agent to boot one and it will stream live here.",
        loading: false
      )
    case .lane(let targetLane):
      let isUp = appleDeviceRunningName(appleStatus) != nil || hintMatchesTarget(targetLane) != nil
      if isUp {
        embeddedSimulatorViewer(targetLane: targetLane)
          .id(targetLane)
          .environment(\.liveStageTransparentBackdrop, true)
          .environment(\.liveStageEmbeddedInDrawer, true)
          .shadow(color: .black.opacity(0.22), radius: 18, y: 8)
          .padding(.horizontal, 12)
          .padding(.bottom, 12)
          .frame(maxWidth: .infinity, maxHeight: .infinity)
      } else {
        WorkDrawerEmptyDeviceStage(
          tab: .ios,
          title: loading && appleStatus == nil ? "Checking simulator…" : "Apple Simulator",
          subtitle: "No simulator is running on \(syncService.laneMachineName(laneId: targetLane)) yet. Ask the agent to boot one, or switch Source above to \(Brand.cloudName) iPhone.",
          loading: loading && appleStatus == nil,
          primaryTitle: "Open simulator viewer",
          primarySymbol: "iphone",
          onPrimary: {
            onOpenLiveStage(.simulator(appleStatus), targetLane)
          }
        )
      }
    }
  }

  @ViewBuilder
  private func embeddedSimulatorViewer(targetLane: String) -> some View {
    #if DEBUG
    let preview: AppleDeviceViewerPreview? = {
      if case .simulator(let p)? = WorkSessionDestinationView.fixtureStagePreview(.simulator) {
        return p
      }
      return nil
    }()
    AppleDeviceViewer(
      laneId: targetLane,
      chatSessionId: sessionId,
      initialStatus: appleStatus,
      presentation: .pane(.beside),
      chromeInsets: EdgeInsets(),
      preview: preview
    )
    #else
    AppleDeviceViewer(
      laneId: targetLane,
      chatSessionId: sessionId,
      initialStatus: appleStatus,
      presentation: .pane(.beside),
      chromeInsets: EdgeInsets()
    )
    #endif
  }

  @ViewBuilder
  private var cloudIphoneStage: some View {
    let words = CloudBalanceWords(accountStore.account)
    let isReady = cloudStatus?.isReady == true
    let isStarting = cloudStatus?.isStarting == true || startingCloud
    let deviceName = cloudIphoneDeviceName(cloudStatus?.phone?.device)

    if isReady {
      ZStack(alignment: .bottom) {
        #if DEBUG
        let previewPhone: CloudIphoneStatus? = {
          if case .cloudIphone(let p)? = WorkSessionDestinationView.fixtureStagePreview(.cloudIphone) {
            return p
          }
          return nil
        }()
        CloudIphoneLiveViewer(
          laneId: laneId,
          sessionId: sessionId,
          initialStatus: cloudStatus,
          presentation: .pane(.beside),
          chromeInsets: EdgeInsets(),
          syncService: syncService,
          previewStatus: previewPhone
        )
        #else
        CloudIphoneLiveViewer(
          laneId: laneId,
          sessionId: sessionId,
          initialStatus: cloudStatus,
          presentation: .pane(.beside),
          chromeInsets: EdgeInsets(),
          syncService: syncService
        )
        #endif
      }
      .id("cloud-iphone|\(cloudStatus?.phone?.id ?? sessionId)")
      .environment(\.liveStageTransparentBackdrop, true)
      .environment(\.liveStageEmbeddedInDrawer, true)
      .shadow(color: .black.opacity(0.22), radius: 18, y: 8)
      .padding(.horizontal, 12)
      .padding(.bottom, 12)
      .frame(maxWidth: .infinity, maxHeight: .infinity)
    } else {
      let minsHint = cloudStatus?.minutes.map { words.phoneLeft($0).text }
      WorkDrawerEmptyDeviceStage(
        tab: .ios,
        title: isStarting ? "Starting \(Brand.cloudName) iPhone…" : "\(Brand.cloudName) iPhone",
        subtitle: isStarting
          ? "Provisioning \(deviceName). It will appear live right here as soon as it boots."
          : "Boot a cloud iPhone with zero local Xcode setup. \(minsHint.map { "\($0)." } ?? "")",
        loading: isStarting || (loading && cloudStatus == nil),
        primaryTitle: isStarting ? "Open live stage" : "Start \(Brand.cloudName) iPhone",
        primarySymbol: "iphone.gen3",
        onPrimary: {
          if isStarting {
            onOpenLiveStage(.cloudIphone(cloudStatus), laneId)
          } else {
            Task { await startCloudIphone() }
          }
        }
      )
    }
  }

  private func refresh() async {
    if isCloudSelected {
      let gen = CloudIphoneLiveStore.shared.generation
      do {
        let next = try await syncService.fetchCloudIphoneStatus(sessionId: sessionId)
        guard !Task.isCancelled, isCloudSelected else { return }
        cloudStatus = next
        CloudIphoneLiveStore.shared.noteStatus(next, generation: gen)
        loading = false
      } catch {
        if !(error is CancellationError) {
          workToolsDrawerLog.warning("cloud iPhone drawer poll failed: \(CrashReporting.redactedErrorDescription(error), privacy: .public)")
        }
        guard !Task.isCancelled, isCloudSelected else { return }
        loading = false
      }
    } else if case .lane(let targetLane) = targetResolution, !targetLane.isEmpty {
      do {
        let next = try await syncService.fetchAppleDeviceStatus(laneId: targetLane)
        guard !Task.isCancelled, !isCloudSelected, appleStatusLaneId == targetLane else { return }
        appleStatus = next
        loading = false
      } catch {
        if !(error is CancellationError) {
          workToolsDrawerLog.warning("iOS simulator drawer poll failed: \(CrashReporting.redactedErrorDescription(error), privacy: .public)")
        }
        guard !Task.isCancelled, !isCloudSelected, appleStatusLaneId == targetLane else { return }
        loading = false
      }
    } else {
      loading = false
    }
  }

  private func startCloudIphone() async {
    guard !startingCloud else { return }
    startingCloud = true
    actionError = nil
    defer { startingCloud = false }
    do {
      try await syncService.startCloudIphone(sessionId: sessionId)
      await refresh()
      onOpenLiveStage(.cloudIphone(cloudStatus), laneId)
    } catch {
      actionError = error.localizedDescription
    }
  }
}

/// Android tab inside the Unified Work Tools Drawer: Source Switcher + Live Stage.
struct WorkAndroidDeviceToolTabView: View {
  let laneId: String
  let sessionId: String
  let remoteDevices: [WorkRemoteWorkDevice]
  var liveStreamHint: WorkNowLiveStreamItem? = nil
  var isChatTurnRunning: Bool = false
  let onOpenLiveStage: (LiveStage.Seed, String) -> Void
  let onAskAgent: (String) -> Void

  @ObservedObject private var syncPublishes = SyncMenuSafePublisher.shared
  @ObservedObject private var sourcesStore = WorkChatDeviceSourcesStore.shared
  @Environment(\.scenePhase) private var scenePhase
  @State private var androidStatus: AndroidDeviceStatus?
  @State private var androidStatusLaneId: String = ""
  @State private var loading = true

  private var syncService: SyncService { syncPublishes.service }
  private var targetResolution: WorkDrawerTargetResolution {
    workDrawerResolveTarget(
      kind: .android,
      chosen: sourcesStore.choice(for: .android, sessionId: sessionId),
      chatLaneId: laneId,
      sessionId: sessionId,
      remoteDevices: remoteDevices,
      syncService: syncService
    )
  }

  private func hintMatchesTarget(_ targetLane: String) -> Bool {
    guard case .android(let hintLane, _) = liveStreamHint?.kind else { return false }
    let resolvedHint = hintLane.isEmpty ? laneId : hintLane
    return resolvedHint == targetLane
  }

  private var resolvedAgentActivity: String? {
    if let owner = androidDeviceOwnerLabel(androidStatus?.owner) {
      return "Using emulator (\(owner))"
    }
    if case .lane(let targetLane) = targetResolution,
       hintMatchesTarget(targetLane),
       liveStreamHint?.isAgentActive == true {
      return "Using emulator"
    }
    return nil
  }

  private var pollTaskId: String {
    guard scenePhase == .active else { return "inactive" }
    switch targetResolution {
    case .lane(let targetLane): return "\(sessionId)|android|\(targetLane)"
    case .pendingRemote(let name): return "\(sessionId)|pending|\(name)"
    }
  }

  var body: some View {
    VStack(spacing: 0) {
      let expandLane: String? = {
        if case .lane(let targetLane) = targetResolution { return targetLane }
        return nil
      }()
      let label: String? = {
        switch targetResolution {
        case .lane(let targetLane):
          return androidStatus.map { androidDeviceDisplayName($0) }
            ?? (hintMatchesTarget(targetLane) ? liveStreamHint?.title : nil)
        case .pendingRemote(let name):
          return name
        }
      }()

      WorkDrawerDeviceHeaderBar(
        kind: .android,
        sessionId: sessionId,
        laneId: laneId,
        agentActivity: resolvedAgentActivity,
        deviceLabel: label,
        remoteDevices: remoteDevices,
        accentColor: WorkUnifiedToolTab.android.accentColor,
        showExpand: expandLane != nil,
        onExpand: {
          if let expandLane {
            onOpenLiveStage(.android(androidStatus), expandLane)
          }
        },
        onSwitchSource: { _ in },
        onAskAgent: onAskAgent
      )

      switch targetResolution {
      case .pendingRemote(let machineName):
        WorkDrawerEmptyDeviceStage(
          tab: .android,
          title: "Source set to \(machineName)",
          subtitle: "No Android emulator is running on \(machineName) for this chat yet. Ask the agent to boot one and it will stream live here.",
          loading: false
        )
      case .lane(let targetLane):
        let isUp = androidStatus.flatMap { androidDeviceState($0) } == "booted" || hintMatchesTarget(targetLane)
        if isUp {
          #if DEBUG
          let preview: AndroidDeviceViewerPreview? = {
            if case .android(let p)? = WorkSessionDestinationView.fixtureStagePreview(.android) { return p }
            return nil
          }()
          AndroidDeviceViewer(
            laneId: targetLane,
            chatSessionId: sessionId,
            initialStatus: androidStatus,
            presentation: .pane(.beside),
            chromeInsets: EdgeInsets(),
            preview: preview
          )
          .id(targetLane)
          .environment(\.liveStageTransparentBackdrop, true)
          .environment(\.liveStageEmbeddedInDrawer, true)
          #else
          AndroidDeviceViewer(
            laneId: targetLane,
            chatSessionId: sessionId,
            initialStatus: androidStatus,
            presentation: .pane(.beside),
            chromeInsets: EdgeInsets()
          )
          .id(targetLane)
          .environment(\.liveStageTransparentBackdrop, true)
          .environment(\.liveStageEmbeddedInDrawer, true)
          #endif
        } else {
          WorkDrawerEmptyDeviceStage(
            tab: .android,
            title: loading && androidStatus == nil ? "Checking emulator…" : "Android Emulator",
            subtitle: "No Android emulator is running on \(syncService.laneMachineName(laneId: targetLane)) yet.",
            loading: loading && androidStatus == nil,
            primaryTitle: "Open emulator viewer",
            primarySymbol: "iphone",
            onPrimary: { onOpenLiveStage(.android(androidStatus), targetLane) }
          )
        }
      }
    }
    .task(id: pollTaskId) {
      guard scenePhase == .active else { return }
      guard case .lane(let targetLane) = targetResolution, !targetLane.isEmpty else {
        androidStatus = nil
        androidStatusLaneId = ""
        loading = false
        return
      }
      if targetLane != androidStatusLaneId {
        androidStatus = nil
        androidStatusLaneId = targetLane
        loading = true
      }
      while !Task.isCancelled {
        do {
          let next = try await syncService.fetchAndroidDeviceStatus(laneId: targetLane)
          guard !Task.isCancelled, androidStatusLaneId == targetLane else { return }
          androidStatus = next
        } catch {
          if !(error is CancellationError) {
            workToolsDrawerLog.warning("Android drawer poll failed: \(CrashReporting.redactedErrorDescription(error), privacy: .public)")
          }
          guard !Task.isCancelled, androidStatusLaneId == targetLane else { return }
        }
        loading = false
        try? await Task.sleep(for: .seconds(5))
      }
    }
  }
}

/// Desktop / Lane Screen tab inside the Unified Work Tools Drawer: Source Switcher + Live Stage.
struct WorkDesktopDeviceToolTabView: View {
  let laneId: String
  let sessionId: String
  let remoteDevices: [WorkRemoteWorkDevice]
  var liveStreamHint: WorkNowLiveStreamItem? = nil
  var isChatTurnRunning: Bool = false
  let onOpenLiveStage: (LiveStage.Seed, String) -> Void
  let onAskAgent: (String) -> Void

  @ObservedObject private var syncPublishes = SyncMenuSafePublisher.shared
  @ObservedObject private var sourcesStore = WorkChatDeviceSourcesStore.shared

  private var syncService: SyncService { syncPublishes.service }
  private var targetResolution: WorkDrawerTargetResolution {
    workDrawerResolveTarget(
      kind: .screen,
      chosen: sourcesStore.choice(for: .screen, sessionId: sessionId),
      chatLaneId: laneId,
      sessionId: sessionId,
      remoteDevices: remoteDevices,
      syncService: syncService
    )
  }

  private func hintMatchesTarget(_ targetLane: String) -> Bool {
    guard case .macDesktop(let hintLane, _, _) = liveStreamHint?.kind else { return false }
    let resolvedHint = hintLane.isEmpty ? laneId : hintLane
    return resolvedHint == targetLane
  }

  private var resolvedAgentActivity: String? {
    if case .lane(let targetLane) = targetResolution,
       hintMatchesTarget(targetLane),
       liveStreamHint?.isAgentActive == true {
      return "Driving desktop"
    }
    return isChatTurnRunning ? "Agent turn active" : nil
  }

  var body: some View {
    VStack(spacing: 0) {
      let expandLane: String? = {
        if case .lane(let targetLane) = targetResolution { return targetLane }
        return nil
      }()
      let label: String = {
        switch targetResolution {
        case .lane(let targetLane): return syncService.laneMachineName(laneId: targetLane)
        case .pendingRemote(let name): return name
        }
      }()

      WorkDrawerDeviceHeaderBar(
        kind: .screen,
        sessionId: sessionId,
        laneId: laneId,
        agentActivity: resolvedAgentActivity,
        deviceLabel: label,
        remoteDevices: remoteDevices,
        accentColor: WorkUnifiedToolTab.desktop.accentColor,
        showExpand: expandLane != nil,
        onExpand: {
          if let expandLane {
            onOpenLiveStage(.macDesktop(nil), expandLane)
          }
        },
        onSwitchSource: { _ in },
        onAskAgent: onAskAgent
      )

      switch targetResolution {
      case .pendingRemote(let machineName):
        WorkDrawerEmptyDeviceStage(
          tab: .desktop,
          title: "Source set to \(machineName)",
          subtitle: "No desktop screen is running on \(machineName) for this chat yet. Ask the agent to use it and it will stream live here.",
          loading: false
        )
      case .lane(let targetLane):
        if hintMatchesTarget(targetLane) {
          #if DEBUG
          let preview: MacDesktopViewerPreview? = {
            if case .macDesktop(let p)? = WorkSessionDestinationView.fixtureStagePreview(.macDesktop) { return p }
            return nil
          }()
          MacDesktopViewer(
            laneId: targetLane,
            initialState: nil,
            chatSessionId: sessionId,
            presentation: .pane(.beside),
            chromeInsets: EdgeInsets(),
            preview: preview
          )
          .id(targetLane)
          .environment(\.liveStageTransparentBackdrop, true)
          .environment(\.liveStageEmbeddedInDrawer, true)
          #else
          MacDesktopViewer(
            laneId: targetLane,
            initialState: nil,
            chatSessionId: sessionId,
            presentation: .pane(.beside),
            chromeInsets: EdgeInsets()
          )
          .id(targetLane)
          .environment(\.liveStageTransparentBackdrop, true)
          .environment(\.liveStageEmbeddedInDrawer, true)
          #endif
        } else {
          WorkToolsSheet(laneId: targetLane, tool: .macDesktop, embedded: true)
            .id(targetLane)
        }
      }
    }
  }
}

/// App Control tab inside the Unified Work Tools Drawer: Source Switcher + live App Control surface.
struct WorkAppControlDeviceToolTabView: View {
  let laneId: String
  let sessionId: String
  let remoteDevices: [WorkRemoteWorkDevice]
  var liveStreamHint: WorkNowLiveStreamItem? = nil
  var isChatTurnRunning: Bool = false
  let onOpenLiveStage: (LiveStage.Seed, String) -> Void
  let onAskAgent: (String) -> Void

  @ObservedObject private var syncPublishes = SyncMenuSafePublisher.shared
  @ObservedObject private var sourcesStore = WorkChatDeviceSourcesStore.shared

  private var syncService: SyncService { syncPublishes.service }
  private var targetResolution: WorkDrawerTargetResolution {
    workDrawerResolveTarget(
      kind: .app,
      chosen: sourcesStore.choice(for: .app, sessionId: sessionId),
      chatLaneId: laneId,
      sessionId: sessionId,
      remoteDevices: remoteDevices,
      syncService: syncService
    )
  }

  private var resolvedAgentActivity: String? {
    if liveStreamHint?.isAgentActive == true { return "Driving app" }
    return isChatTurnRunning ? "Agent turn active" : nil
  }

  var body: some View {
    VStack(spacing: 0) {
      let expandLane: String? = {
        if case .lane(let targetLane) = targetResolution { return targetLane }
        return nil
      }()
      let label: String = {
        switch targetResolution {
        case .lane(let targetLane): return syncService.laneMachineName(laneId: targetLane)
        case .pendingRemote(let name): return name
        }
      }()

      WorkDrawerDeviceHeaderBar(
        kind: .app,
        sessionId: sessionId,
        laneId: laneId,
        agentActivity: resolvedAgentActivity,
        deviceLabel: label,
        remoteDevices: remoteDevices,
        accentColor: WorkUnifiedToolTab.appControl.accentColor,
        showExpand: expandLane != nil,
        onExpand: {
          if let expandLane {
            onOpenLiveStage(.appControl(nil), expandLane)
          }
        },
        onSwitchSource: { _ in },
        onAskAgent: onAskAgent
      )

      switch targetResolution {
      case .pendingRemote(let machineName):
        WorkDrawerEmptyDeviceStage(
          tab: .appControl,
          title: "Source set to \(machineName)",
          subtitle: "No App Control session is running on \(machineName) for this chat yet. Ask the agent to launch an app there.",
          loading: false
        )
      case .lane(let targetLane):
        WorkToolsSheet(laneId: targetLane, tool: .appControl, embedded: true)
          .id(targetLane)
      }
    }
  }
}
