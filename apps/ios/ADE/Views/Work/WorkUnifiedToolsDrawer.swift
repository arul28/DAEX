import OSLog
import SwiftUI

private let workToolsDrawerLog = Logger(subsystem: "com.ade.ios", category: "WorkToolsDrawer")

// MARK: - Unified Device Target Resolution (Shared Across Duo Pane, Drawer & Grid)

/// Authoritative streaming target for a device tool (`iOS`, `Android`, `Desktop`, `App Control`).
/// Shared across `DuoToolsPane`, `WorkUnifiedToolsDrawer`, and `LiveStage` so every entry point
/// resolves the exact same machine and lane (preventing local-video bleed or macOS-only errors
/// on Windows/Linux chats with active remote Mac simulators).
enum WorkDrawerTargetResolution: Equatable {
  /// Ready to poll and stream from this lane id (chat's own lane or registered remote work-copy lane).
  case lane(String, machineName: String, isRemote: Bool)
  /// DAEX Cloud iPhone selected or auto-resolved for this chat.
  case cloudIphone
  /// A different remote machine is explicitly chosen, but it has no remote work copy lane
  /// registered yet; render an explicit waiting/setup state instead of local video.
  case pendingRemote(machineKey: String, machineName: String)
  /// The chat's own computer cannot host this tool (e.g. iOS Simulator on Windows/Linux) and
  /// no remote computer or Cloud iPhone is active yet; prompt source selection cleanly.
  case unsupportedLocal(machineName: String, hasAlternatives: Bool)

  var laneId: String? {
    if case .lane(let id, _, _) = self { return id }
    return nil
  }

  var isCloud: Bool {
    if case .cloudIphone = self { return true }
    return false
  }
}

@MainActor
func workDrawerResolveTarget(
  kind: WorkDeviceKind,
  chosen: WorkDeviceSourceChoice?,
  chatLaneId: String,
  sessionId: String,
  remoteDevices: [WorkRemoteWorkDevice],
  liveStreams: [WorkNowLiveStreamItem] = [],
  overrideLaneId: String? = nil,
  preferLocal: Bool = false,
  syncService: SyncService
) -> WorkDrawerTargetResolution {
  // 1. Explicit tapped stream target (e.g. tapping the Mac Studio Now Live pill).
  if let override = overrideLaneId?.trimmingCharacters(in: .whitespacesAndNewlines), !override.isEmpty {
    let isRemote = override != chatLaneId
    let name = syncService.laneMachineName(laneId: override)
    return .lane(override, machineName: name, isRemote: isRemote)
  }

  let options = syncService.workToolMachineOptions(
    for: kind,
    sessionId: sessionId,
    laneId: chatLaneId,
    remoteDevices: remoteDevices,
    chosen: chosen
  )
  let chatMachineName = syncService.chatMachineName(sessionId: sessionId)
    ?? syncService.laneMachineName(laneId: chatLaneId)

  // 2. Explicit persisted user preference in WorkChatDeviceSourcesStore.
  if let chosen {
    if chosen.isCloud && kind == .ios {
      return .cloudIphone
    }
    if case .machine(let machineKey, let label, _) = chosen {
      let lowered = machineKey.lowercased()
      if let matched = options.first(where: { $0.key.lowercased() == lowered }) {
        if matched.isChat {
          return .lane(chatLaneId, machineName: matched.name, isRemote: false)
        }
        if let remoteLane = matched.remoteLaneId, !remoteLane.isEmpty {
          return .lane(remoteLane, machineName: matched.name, isRemote: true)
        }
        if let dev = remoteDevices.first(where: { $0.machineKey.lowercased() == lowered }),
           let remoteLane = syncService.registerRemoteWorkCopyLane(dev),
           !remoteLane.isEmpty {
          return .lane(remoteLane, machineName: matched.name, isRemote: true)
        }
        return .pendingRemote(machineKey: matched.key, machineName: matched.name)
      }
      if let dev = remoteDevices.first(where: { $0.machineKey.lowercased() == lowered }),
         let remoteLane = syncService.registerRemoteWorkCopyLane(dev),
         !remoteLane.isEmpty {
        let name = dev.machineName.isEmpty ? label : dev.machineName
        return .lane(remoteLane, machineName: name.isEmpty ? machineKey : name, isRemote: true)
      }
      let fallbackName = label.trimmingCharacters(in: .whitespacesAndNewlines)
      return .pendingRemote(machineKey: machineKey, machineName: fallbackName.isEmpty ? machineKey : fallbackName)
    }
  }

  // 2b. If the user explicitly selected the local chat machine in this viewing
  // session (wire `"here"` clears `chosen`), honor it if compatible before
  // falling back to automatic remote-stream routing.
  if preferLocal, let chatOpt = options.first(where: \.isChat) {
    return .lane(chatLaneId, machineName: chatOpt.name, isRemote: false)
  }

  // 3. Automatic resolution: prefer an actively streaming device for this chat & kind
  // (e.g. a remote Mac Studio simulator on a Windows chat, or an active same-chat Cloud iPhone).
  for stream in liveStreams {
    switch (kind, stream.kind) {
    case (.ios, .simulator(let streamLane, let remoteMachine)):
      let targetLane = streamLane.isEmpty ? chatLaneId : streamLane
      let isRemote = remoteMachine != nil || targetLane != chatLaneId
      let name = remoteMachine ?? syncService.laneMachineName(laneId: targetLane)
      return .lane(targetLane, machineName: name, isRemote: isRemote)
    case (.ios, .cloudIphone):
      // Only auto-select Cloud iPhone when it belongs to this chat OR the chat host cannot run iOS.
      let cloudChatId = CloudIphoneLiveStore.shared.badge?.chatSessionId
      let chatCanRunIos = options.contains(where: \.isChat)
      if cloudChatId == sessionId || !chatCanRunIos {
        return .cloudIphone
      }
    case (.android, .android(let streamLane, let remoteMachine)):
      let targetLane = streamLane.isEmpty ? chatLaneId : streamLane
      let isRemote = remoteMachine != nil || targetLane != chatLaneId
      let name = remoteMachine ?? syncService.laneMachineName(laneId: targetLane)
      return .lane(targetLane, machineName: name, isRemote: isRemote)
    case (.screen, .macDesktop(let streamLane, let remoteMachine, _)):
      let targetLane = streamLane.isEmpty ? chatLaneId : streamLane
      let isRemote = remoteMachine != nil || targetLane != chatLaneId
      let name = remoteMachine ?? syncService.laneMachineName(laneId: targetLane)
      return .lane(targetLane, machineName: name, isRemote: isRemote)
    case (.app, .appControl(let streamLane)):
      let targetLane = streamLane.isEmpty ? chatLaneId : streamLane
      return .lane(targetLane, machineName: syncService.laneMachineName(laneId: targetLane), isRemote: targetLane != chatLaneId)
    default:
      continue
    }
  }

  // 4. If the chat's own machine supports this tool, use the chat lane.
  if let chatOpt = options.first(where: \.isChat) {
    return .lane(chatLaneId, machineName: chatOpt.name, isRemote: false)
  }

  // 5. Chat machine cannot run this tool (e.g. Windows/Linux chat for iOS):
  //    iterate compatible remote work copies until one successfully registers.
  for dev in remoteDevices {
    let supports: Bool
    switch kind {
    case .ios: supports = dev.simulator
    case .android: supports = dev.android
    case .screen: supports = dev.desktop
    case .app: supports = dev.appControl
    }
    guard supports else { continue }
    if let remoteLane = syncService.registerRemoteWorkCopyLane(dev), !remoteLane.isEmpty {
      let name = dev.machineName.isEmpty ? dev.machineKey : dev.machineName
      return .lane(remoteLane, machineName: name, isRemote: true)
    }
  }

  // 6. Otherwise show a clean, actionable source chooser instead of hitting an unsupported host.
  return .unsupportedLocal(machineName: chatMachineName, hasAlternatives: !options.isEmpty)
}

// MARK: - Unified Work Tools Drawer (Full-Pane Bento Grid + Edge-to-Edge Tool Views)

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
  @ObservedObject var livePillStore: WorkNowLivePillStore
  var gridContext: WorkToolsGridContext = WorkToolsGridContext()
  var isChatTurnRunning: Bool = false
  let onOpenLiveStage: (LiveStage.Seed, String) -> Void
  let onAskAgent: (String) -> Void
  var onOpenPr: (() -> Void)? = nil
  var onOpenChatInfo: (() -> Void)? = nil

  @Environment(\.dismiss) private var dismiss
  @State private var activeTab: WorkUnifiedToolTab?

  private var machineName: String {
    SyncService.shared?.laneMachineName(laneId: laneId) ?? ""
  }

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
    gridContext: WorkToolsGridContext = WorkToolsGridContext(),
    isChatTurnRunning: Bool = false,
    initialTab: WorkUnifiedToolTab?,
    onOpenLiveStage: @escaping (LiveStage.Seed, String) -> Void,
    onAskAgent: @escaping (String) -> Void,
    onOpenPr: (() -> Void)? = nil,
    onOpenChatInfo: (() -> Void)? = nil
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
    _livePillStore = ObservedObject(wrappedValue: livePillStore)
    self.gridContext = gridContext
    self.isChatTurnRunning = isChatTurnRunning
    _activeTab = State(initialValue: initialTab)
    self.onOpenLiveStage = onOpenLiveStage
    self.onAskAgent = onAskAgent
    self.onOpenPr = onOpenPr
    self.onOpenChatInfo = onOpenChatInfo
  }

  var body: some View {
    NavigationStack {
      ZStack {
        WorkToolsPickerBackdropView()

        if let tab = activeTab {
          // Strictly lazy-mounted: ONLY the active tool exists in the view
          // hierarchy. Returning to the Bento grid cancels polls & tears down
          // live sockets/WebViews immediately. Zero top tab strip!
          activeTabContent(tab)
            .id(tab)
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .transition(.opacity)
        } else {
          WorkToolsPickerGridView(
            laneId: laneId,
            sessionId: sessionId,
            lanes: lanes,
            snapshot: livePillStore.snapshot,
            machineName: machineName,
            context: gridContext,
            remoteDevices: remoteDevices,
            onPickTab: { picked in
              if picked == .pr, let onOpenPr {
                dismiss()
                onOpenPr()
                return
              }
              if picked == .chatInfo, let onOpenChatInfo {
                dismiss()
                onOpenChatInfo()
                return
              }
              withAnimation(.snappy(duration: 0.2)) {
                activeTab = picked
              }
            }
          )
          .transition(.opacity)
        }
      }
      .navigationTitle(activeTab?.title ?? "Tools")
      .navigationBarTitleDisplayMode(.inline)
      .toolbar {
        if activeTab != nil {
          ToolbarItem(placement: .topBarLeading) {
            Button {
              ADEHaptics.light()
              withAnimation(.snappy(duration: 0.2)) {
                activeTab = nil
              }
            } label: {
              HStack(spacing: 5) {
                Image(systemName: "square.grid.2x2")
                  .font(.system(size: 14, weight: .semibold))
                Text("Tools")
                  .font(.subheadline.weight(.medium))
              }
            }
            .accessibilityLabel("Back to all tools")
            .accessibilityIdentifier("WorkToolsDrawer.BackToGrid")
          }
        }
        ToolbarItem(placement: .topBarTrailing) {
          Button(role: .close) { dismiss() }
            .accessibilityLabel("Close Tools")
            .accessibilityIdentifier("WorkToolsDrawer.Close")
        }
      }
    }
    .accessibilityIdentifier("WorkToolsDrawer")
  }

  /// The browser's live page with its orb, like the other live tools here. A
  /// computer that serves no picture of a tab gets its tabs as a list.
  @ViewBuilder
  private var drawerBrowser: some View {
    if SyncService.shared?.supportsWorkToolsBrowserTabFrame(laneId: laneId) == true {
      WorkToolsSheet(
        laneId: laneId,
        tool: .browser,
        stage: WorkToolsBrowserStageHost(
          chatSessionId: sessionId, presentation: .pane(.beside), chromeInsets: EdgeInsets()
        ),
        onOpenStage: { tabId in
          dismiss()
          onOpenLiveStage(.browser(nil, tabId: tabId), laneId)
        }
      )
      .environment(\.liveStageTransparentBackdrop, true)
      .environment(\.liveStageEmbeddedInDrawer, true)
    } else {
      WorkToolsSheet(laneId: laneId, tool: .browser, embedded: true)
    }
  }

  @ViewBuilder
  private func activeTabContent(_ tab: WorkUnifiedToolTab) -> some View {
    switch tab {
    case .git:
      WorkDrawerGitTabView(laneId: laneId, lanes: lanes)
    case .files:
      FilesRootScreen(preferredLaneId: laneId.isEmpty ? nil : laneId, embeddedInPane: true)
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
        liveStreams: livePillStore.snapshot.streams,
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
        liveStreams: livePillStore.snapshot.streams,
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
        liveStreams: livePillStore.snapshot.streams,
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
      drawerBrowser
    case .appControl:
      WorkAppControlDeviceToolTabView(
        laneId: laneId,
        sessionId: sessionId,
        remoteDevices: remoteDevices,
        liveStreams: livePillStore.snapshot.streams,
        onOpenLiveStage: { seed, targetLane in
          dismiss()
          onOpenLiveStage(seed, targetLane)
        },
        onAskAgent: { message in
          dismiss()
          onAskAgent(message)
        }
      )
    case .pr, .chatInfo:
      EmptyView()
    }
  }
}

// MARK: - Device Tool Views (Source Switcher + Full-Pane Live Stage)

/// iOS view inside `WorkUnifiedToolsDrawer`:
/// Unified Source Switcher (Local Mac Simulator · Remote Mac Simulators · DAEX Cloud iPhone)
/// + full-pane embedded live stage + one-tap expand to full-screen `LiveStage`.
struct WorkIosDeviceToolTabView: View {
  let laneId: String
  let sessionId: String
  let remoteDevices: [WorkRemoteWorkDevice]
  var liveStreams: [WorkNowLiveStreamItem] = []
  var isChatTurnRunning: Bool = false
  let onOpenLiveStage: (LiveStage.Seed, String) -> Void
  let onAskAgent: (String) -> Void

  @ObservedObject private var sourcesStore = WorkChatDeviceSourcesStore.shared
  @ObservedObject private var accountStore = AccountCloudStore.shared
  @Environment(\.scenePhase) private var scenePhase
  @Environment(\.openURL) private var openURL

  @State private var appleStatus: AppleDeviceStatus?
  @State private var appleStatusLaneId: String = ""
  @State private var cloudStatus: CloudIphoneStatus?
  @State private var loading = true
  @State private var startingCloud = false
  @State private var openingPreviewLink: Set<WorkIosPhonePreviewLinkKind> = []
  @State private var previewGeneration = 0
  @State private var offerExpoGo = false
  /// The computer's answer when this app can't run in App Store Expo Go, so the
  /// plain "use a development build" message replaces the button.
  @State private var expoNeedsDevBuild: ApplePreviewSendResult?
  @State private var actionError: String?

  private var syncService: SyncService? { SyncService.shared }
  private var chosen: WorkDeviceSourceChoice? { sourcesStore.choice(for: .ios, sessionId: sessionId) }
  private var liveStreamHint: WorkNowLiveStreamItem? {
    liveStreams.first(where: { $0.unifiedTab == .ios })
  }

  private var targetResolution: WorkDrawerTargetResolution {
    guard let syncService else { return .unsupportedLocal(machineName: "", hasAlternatives: false) }
    return workDrawerResolveTarget(
      kind: .ios,
      chosen: chosen,
      chatLaneId: laneId,
      sessionId: sessionId,
      remoteDevices: remoteDevices,
      liveStreams: liveStreams,
      preferLocal: sourcesStore.isExplicitLocal(for: .ios, sessionId: sessionId),
      syncService: syncService
    )
  }

  private var isCloudSelected: Bool { targetResolution.isCloud }

  private var pollKey: String {
    guard scenePhase == .active else { return "inactive" }
    switch targetResolution {
    case .cloudIphone: return "\(sessionId)|cloud"
    case .lane(let targetLane, _, _): return "\(sessionId)|sim|\(targetLane)"
    case .pendingRemote(_, let name): return "\(sessionId)|pending|\(name)"
    case .unsupportedLocal(let name, _): return "\(sessionId)|unsupported|\(name)"
    }
  }

  private func hintMatchesTarget(_ targetLane: String) -> String? {
    guard case .simulator(let hintLane, _) = liveStreamHint?.kind else { return nil }
    let resolvedHint = hintLane.isEmpty ? laneId : hintLane
    return resolvedHint == targetLane ? liveStreamHint?.title : nil
  }

  private var cloudAgentActivity: String? {
    guard cloudStatus?.isReady == true else { return nil }
    if cloudStatus?.chatSessionId == sessionId {
      if isChatTurnRunning { return "Using \(Brand.cloudName) iPhone" }
      if let lastMs = cloudStatus?.lastActivityAt, lastMs > 0 {
        let ageSec = Date().timeIntervalSince1970 - (lastMs / 1000.0)
        if ageSec >= 0 && ageSec < 25 { return "Using \(Brand.cloudName) iPhone" }
      }
    }
    return nil
  }

  private var resolvedAgentActivity: String? {
    if isCloudSelected { return cloudAgentActivity }
    if let owner = appleDeviceOwnerLabel(appleStatus?.owner) {
      return "Using simulator (\(owner))"
    }
    if case .lane(let targetLane, _, _) = targetResolution,
       hintMatchesTarget(targetLane) != nil,
       liveStreamHint?.isAgentActive == true {
      return "Using simulator"
    }
    return nil
  }

  private var resolvedDeviceLabel: String? {
    switch targetResolution {
    case .cloudIphone:
      return cloudIphoneDeviceName(cloudStatus?.phone?.device)
    case .lane(let targetLane, _, _):
      return appleDeviceRunningName(appleStatus) ?? hintMatchesTarget(targetLane)
    case .pendingRemote(_, let name):
      return name
    case .unsupportedLocal(let name, _):
      return name.isEmpty ? nil : name
    }
  }

  private var canExpandToLiveStage: Bool {
    switch targetResolution {
    case .cloudIphone: return cloudStatus?.isReady == true
    case .lane(let targetLane, _, _):
      return appleDeviceRunningName(appleStatus) != nil || hintMatchesTarget(targetLane) != nil
    case .pendingRemote, .unsupportedLocal: return false
    }
  }

  private var activePreviewTargetLaneId: String? {
    switch targetResolution {
    case .lane(let targetLane, _, _):
      return targetLane
    case .unsupportedLocal:
      // Windows/Linux hosts cannot run a local iOS Simulator, but they DO run headless
      // Expo preview tunnels and DAEX Cloud AppDrop shares for this lane.
      return laneId.isEmpty ? nil : laneId
    case .cloudIphone, .pendingRemote:
      return nil
    }
  }

  private var hasActiveExpoPreview: Bool {
    appleStatus?.expoPreview?.active == true
  }

  /// A preview runs on the lane's computer with no phone link yet; the phone
  /// can ask for one when the person taps.
  private var hasRunningExpoPreview: Bool {
    guard appleStatus?.expoPreview?.running == true, let targetLane = activePreviewTargetLaneId else { return false }
    return syncService?.supportsApplePreviewSend(laneId: targetLane) == true
  }

  /// What the Expo row shows: the host's facts, with the SDK verdict from a
  /// refused request folded in.
  private var shownExpoPreview: AppleDeviceStatusExpoPreview? {
    guard hasActiveExpoPreview || hasRunningExpoPreview, var preview = appleStatus?.expoPreview else { return nil }
    if let refusal = expoNeedsDevBuild, refusal.previewId == preview.previewId {
      preview.compatibleWithAppStoreExpoGo = false
      preview.sdkMajor = refusal.sdkMajor ?? preview.sdkMajor
      preview.projectName = refusal.projectName ?? preview.projectName
      preview.mismatchReason = nil
    }
    return preview
  }

  private var hasAvailableAppDropShare: Bool {
    appleStatus?.appDropShare?.available == true
  }

  private func openPreviewLink(kind: WorkIosPhonePreviewLinkKind) {
    guard !openingPreviewLink.contains(kind), let syncService, let targetLane = activePreviewTargetLaneId else { return }
    let generation = previewGeneration
    openingPreviewLink.insert(kind)
    if kind == .expoGo { offerExpoGo = false }
    actionError = nil
    Task { @MainActor in
      defer { if previewGeneration == generation { openingPreviewLink.remove(kind) } }
      do {
        // Ask the computer first whenever it can publish: it keeps a live link
        // for the same preview, and renews one that ran out since the last poll.
        if kind == .expoGo, appleStatus?.expoPreview?.running == true,
           syncService.supportsApplePreviewSend(laneId: targetLane) {
          let sent = try await syncService.sendApplePreviewToPhone(laneId: targetLane, previewId: appleStatus?.expoPreview?.previewId)
          guard previewGeneration == generation, activePreviewTargetLaneId == targetLane else { return }
          guard sent.ready else {
            if sent.reason == "needs-dev-build" {
              expoNeedsDevBuild = sent
            } else {
              actionError = sent.message ?? "Couldn’t open this preview. Try again."
            }
            return
          }
        }
        let links = try await syncService.fetchApplePreviewLinks(laneId: targetLane)
        guard previewGeneration == generation, activePreviewTargetLaneId == targetLane else { return }
        let rawUrl: String?
        let allowedSchemes: Set<String>
        switch kind {
        case .expoGo:
          rawUrl = links.expUrl
          allowedSchemes = ["exps", "exp"]
        case .appDrop:
          rawUrl = links.shareUrl
          allowedSchemes = ["https"]
        }
        guard let trimmed = rawUrl?.trimmingCharacters(in: .whitespacesAndNewlines),
              !trimmed.isEmpty,
              let url = URL(string: trimmed),
              let scheme = url.scheme?.lowercased(),
              allowedSchemes.contains(scheme) else {
          actionError = kind == .expoGo
            ? "This preview ended. Ask your agent to start it again."
            : "AppDrop install link is no longer available."
          return
        }
        ADEHaptics.light()
        // Hold this button's progress state until the system accepts or rejects the link.
        let accepted: Bool = await withCheckedContinuation { continuation in
          openURL(url) { continuation.resume(returning: $0) }
        }
        guard !accepted, previewGeneration == generation, activePreviewTargetLaneId == targetLane else { return }
        if kind == .expoGo {
          offerExpoGo = true
        } else {
          actionError = "Couldn’t open AppDrop. Check your browser settings and try again."
        }
      } catch {
        guard previewGeneration == generation, activePreviewTargetLaneId == targetLane else { return }
        actionError = error.localizedDescription
      }
    }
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
        resolvedTarget: targetResolution,
        accentColor: WorkUnifiedToolTab.ios.accentColor,
        showExpand: canExpandToLiveStage,
        onExpand: {
          if isCloudSelected {
            onOpenLiveStage(.cloudIphone(cloudStatus), laneId)
          } else if case .lane(let targetLane, _, _) = targetResolution {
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

      if !isCloudSelected,
         let targetLane = activePreviewTargetLaneId, appleStatusLaneId == targetLane,
         syncService?.supportsApplePreviewLinks(laneId: targetLane) == true,
         (shownExpoPreview != nil || hasAvailableAppDropShare) {
        WorkIosPhonePreviewActionsBar(
          expoPreview: shownExpoPreview,
          appDropShare: hasAvailableAppDropShare ? appleStatus?.appDropShare : nil,
          opening: openingPreviewLink,
          offerExpoGo: offerExpoGo,
          onOpenExpoGo: { openPreviewLink(kind: .expoGo) },
          onOpenAppDrop: { openPreviewLink(kind: .appDrop) }
        )
        .padding(.horizontal, 12)
        .padding(.bottom, 8)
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
        switch targetResolution {
        case .cloudIphone: return "cloud"
        case .lane(let targetLane, _, _): return targetLane
        case .unsupportedLocal: return laneId
        case .pendingRemote: return ""
        }
      }()
      if nextLane != appleStatusLaneId {
        previewGeneration &+= 1
        offerExpoGo = false
        expoNeedsDevBuild = nil
        openingPreviewLink.removeAll()
        actionError = nil
        appleStatus = nil
        appleStatusLaneId = nextLane
        loading = !nextLane.isEmpty
      }
      await refresh()
      guard !nextLane.isEmpty else { return }
      while !Task.isCancelled {
        try? await Task.sleep(for: .seconds(isCloudSelected ? 10 : 5))
        guard !Task.isCancelled else { return }
        await refresh()
      }
    }
  }

  @ViewBuilder
  private var simulatorStage: some View {
    switch targetResolution {
    case .cloudIphone:
      cloudIphoneStage
    case .pendingRemote(_, let machineName):
      WorkToolStateView(
        tab: .ios,
        title: "Ready on \(machineName)",
        subtitle: "No simulator is running on \(machineName) for this chat yet. Ask the agent to boot one and it will stream live here.",
        primaryTitle: "Ask agent to start",
        primarySymbol: "sparkles",
        onPrimary: {
          onAskAgent("Please boot the iOS simulator on \(machineName) for this lane.")
        }
      )
    case .unsupportedLocal(let machineName, let hasAlternatives):
      WorkToolStateView(
        tab: .ios,
        title: "Choose a Mac for iOS",
        subtitle: hasAlternatives
          ? "This chat runs on \(machineName.isEmpty ? "a non-macOS computer" : machineName). Pick a paired Mac or \(Brand.cloudName) iPhone from the Source menu above."
          : "This chat runs on \(machineName.isEmpty ? "a non-macOS computer" : machineName). Pair a Mac or enable \(Brand.cloudName) iPhone to stream iOS simulators."
      )
    case .lane(let targetLane, let machineName, _):
      let matchedApple = appleStatusLaneId == targetLane ? appleStatus : nil
      let isUp = appleDeviceRunningName(matchedApple) != nil || hintMatchesTarget(targetLane) != nil
      if isUp {
        embeddedSimulatorViewer(targetLane: targetLane)
          .id(targetLane)
          .environment(\.liveStageTransparentBackdrop, true)
          .environment(\.liveStageEmbeddedInDrawer, true)
          .frame(maxWidth: .infinity, maxHeight: .infinity)
      } else {
        WorkToolStateView(
          tab: .ios,
          title: loading && appleStatus == nil ? "Checking simulator…" : "Apple Simulator",
          subtitle: "No simulator is running on \(machineName) yet. Ask the agent to boot one, or pick another source above.",
          loading: loading && appleStatus == nil,
          primaryTitle: "Ask agent to start",
          primarySymbol: "sparkles",
          onPrimary: {
            onAskAgent("Please start the iOS simulator for this lane.")
          },
          secondaryTitle: "Open viewer",
          onSecondary: {
            onOpenLiveStage(.simulator(appleStatus), targetLane)
          }
        )
      }
    }
  }

  @ViewBuilder
  private func embeddedSimulatorViewer(targetLane: String) -> some View {
    let initial = appleStatusLaneId == targetLane ? appleStatus : nil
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
      initialStatus: initial,
      presentation: .pane(.beside),
      chromeInsets: EdgeInsets(),
      preview: preview
    )
    #else
    AppleDeviceViewer(
      laneId: targetLane,
      chatSessionId: sessionId,
      initialStatus: initial,
      presentation: .pane(.beside),
      chromeInsets: EdgeInsets()
    )
    #endif
  }

  @ViewBuilder
  private var cloudIphoneStage: some View {
    let words = CloudBalanceWords(accountStore.account)
    let isReady = cloudStatus?.isReady == true
    let isStarting = cloudStatus?.isStarting == true

    // One viewer from the boot to the picture, so its clock runs on.
    if isReady || isStarting, let syncService {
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
      .id("cloud-iphone|\(cloudStatus?.phone?.id ?? sessionId)")
      .environment(\.liveStageTransparentBackdrop, true)
      .environment(\.liveStageEmbeddedInDrawer, true)
      .frame(maxWidth: .infinity, maxHeight: .infinity)
      #else
      CloudIphoneLiveViewer(
        laneId: laneId,
        sessionId: sessionId,
        initialStatus: cloudStatus,
        presentation: .pane(.beside),
        chromeInsets: EdgeInsets(),
        syncService: syncService
      )
      .id("cloud-iphone|\(cloudStatus?.phone?.id ?? sessionId)")
      .environment(\.liveStageTransparentBackdrop, true)
      .environment(\.liveStageEmbeddedInDrawer, true)
      .frame(maxWidth: .infinity, maxHeight: .infinity)
      #endif
    } else if startingCloud || isStarting {
      DeviceBootView(
        name: cloudIphoneDeviceName(cloudStatus?.phone?.device),
        subtitle: Brand.cloudName,
        step: .booting
      )
    } else {
      let minsHint = cloudPhoneMinutesShown(cloudStatus?.minutes, account: accountStore.account).map { words.phoneLeft($0).text }
      WorkToolStateView(
        tab: .ios,
        title: "\(Brand.cloudName) iPhone",
        subtitle: "Boot a cloud iPhone with zero local Xcode setup. \(minsHint.map { "\($0)." } ?? "")",
        loading: loading && cloudStatus == nil,
        primaryTitle: "Start \(Brand.cloudName) iPhone",
        primarySymbol: "iphone.gen3",
        onPrimary: {
          Task { await startCloudIphone() }
        }
      )
    }
  }

  private func refresh() async {
    guard let syncService else { loading = false; return }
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
    } else if let targetLane = activePreviewTargetLaneId, !targetLane.isEmpty {
      do {
        let next = try await syncService.fetchAppleDeviceStatus(laneId: targetLane)
        guard !Task.isCancelled, !isCloudSelected, appleStatusLaneId == targetLane else { return }
        appleStatus = next
        // A stopped or restarted preview gets a fresh check on the next tap.
        if let refusal = expoNeedsDevBuild, next.expoPreview?.previewId != refusal.previewId {
          expoNeedsDevBuild = nil
        }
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
    guard !startingCloud, let syncService else { return }
    startingCloud = true
    actionError = nil
    defer { startingCloud = false }
    do {
      try await syncService.startCloudIphone(sessionId: sessionId)
      guard !Task.isCancelled else { return }
      await refresh()
    } catch {
      actionError = error.localizedDescription
    }
  }
}

private enum WorkIosPhonePreviewLinkKind: Hashable {
  case expoGo
  case appDrop
}

/// Only availability is public. Fetch each link when the person opens it.
private struct WorkIosPhonePreviewActionsBar: View {
  let expoPreview: AppleDeviceStatusExpoPreview?
  let appDropShare: AppleDeviceStatusAppDropShare?
  let opening: Set<WorkIosPhonePreviewLinkKind>
  let offerExpoGo: Bool
  let onOpenExpoGo: () -> Void
  let onOpenAppDrop: () -> Void

  var body: some View {
    VStack(alignment: .leading, spacing: 8) {
      if let expoPreview {
        Text(expoPreview.projectName ?? "App preview").font(.headline)
        // Older hosts send false both for a mismatch and for an unavailable
        // versions service. Leave the link usable when the check is inconclusive.
        // A preview with no link yet has not been checked: the computer checks
        // when the person taps, so it reads as neither fit nor unverified.
        let published = expoPreview.active == true
        let unverified = published && (expoPreview.compatibleWithAppStoreExpoGo == nil || expoPreview.mismatchReason?.hasPrefix("Could not") == true)
        if expoPreview.compatibleWithAppStoreExpoGo == false && !unverified {
          let sdk = expoPreview.sdkMajor.map { " (SDK \($0))" } ?? ""
          Label("This app needs more than Expo Go can run. Ask your agent to make a compatible preview.", systemImage: "exclamationmark.triangle")
            .font(.subheadline)
            .fixedSize(horizontal: false, vertical: true)
          // The technical reason, for whoever wants it.
          DisclosureGroup("Details") {
            VStack(alignment: .leading, spacing: 4) {
              Text("This project\(sdk) doesn’t run in the App Store version of Expo Go; it needs a development build.")
              if let reason = expoPreview.mismatchReason, !reason.isEmpty {
                Text(reason)
              }
            }
            .font(.caption)
            .foregroundStyle(ADEColor.textSecondary)
            .fixedSize(horizontal: false, vertical: true)
          }
          .font(.caption)
        } else {
          if unverified {
            Label("Couldn’t verify Expo Go compatibility. You can still try the preview.", systemImage: "info.circle")
              .font(.subheadline)
              .fixedSize(horizontal: false, vertical: true)
          }
          Button(action: onOpenExpoGo) {
            if opening.contains(.expoGo) { ProgressView().accessibilityLabel("Opening on this iPhone") }
            else { Label("Open on this iPhone", systemImage: "iphone.and.arrow.forward") }
          }
          .buttonStyle(ADEKitButtonStyle(tone: .accent, wide: true, adaptive: true))
          .disabled(opening.contains(.expoGo))
          .accessibilityHint("Opens this app preview in Expo Go")
          if expoPreview.active != true {
            Text("Your phone gets a private link that works for 4 hours.")
              .font(.footnote)
              .foregroundStyle(ADEColor.textSecondary)
              .fixedSize(horizontal: false, vertical: true)
          }
          if offerExpoGo, let store = URL(string: "https://apps.apple.com/app/id982107779") {
            Text("Expo Go couldn’t open this preview.").font(.subheadline)
            Link("Get Expo Go", destination: store)
              .buttonStyle(ADEKitButtonStyle(tone: .accent, wide: true, adaptive: true))
          }
        }
      }
      if let share = appDropShare {
        if expoPreview != nil { Divider() }
        let name = share.appName ?? "iPhone build"
        Text([name, share.version].compactMap { $0 }.joined(separator: " · ")).font(.headline)
        Button(action: onOpenAppDrop) {
          if opening.contains(.appDrop) { ProgressView() }
          else { Label("Open in AppDrop", systemImage: "arrow.up.right.square") }
        }
        .buttonStyle(ADEKitButtonStyle(tone: .accent, wide: true, adaptive: true))
        .disabled(opening.contains(.appDrop))
        .accessibilityLabel(opening.contains(.appDrop) ? "Opening AppDrop" : "Open the AppDrop installation guide for \(name)")
        Text("AppDrop guides you through setup. Enable Developer Mode, pair your phone and allow the AppDrop VPN. With a free Apple ID, refresh every 7 days.")
          .font(.footnote)
          .foregroundStyle(ADEColor.textSecondary)
          .fixedSize(horizontal: false, vertical: true)
      }
    }
    .padding(10)
    .background(ADEColor.cardBackground.opacity(0.92), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
    .overlay(
      RoundedRectangle(cornerRadius: 12, style: .continuous)
        .strokeBorder(ADEColor.border.opacity(0.65), lineWidth: 0.75)
    )
  }
}

#if DEBUG
/// `-adePreviewScreen expo-phone`: the phone row's states over fixtures.
struct WorkIosPhonePreviewActionsGallery: View {
  var body: some View {
    ScrollView {
      VStack(alignment: .leading, spacing: 16) {
        WorkIosPhonePreviewActionsBar(
          expoPreview: AppleDeviceStatusExpoPreview(active: false, running: true, projectName: "daily-planner"),
          appDropShare: nil, opening: [], offerExpoGo: false, onOpenExpoGo: {}, onOpenAppDrop: {}
        )
        WorkIosPhonePreviewActionsBar(
          expoPreview: AppleDeviceStatusExpoPreview(active: true, running: true, sdkMajor: 54, projectName: "daily-planner", compatibleWithAppStoreExpoGo: true),
          appDropShare: nil, opening: [.expoGo], offerExpoGo: false, onOpenExpoGo: {}, onOpenAppDrop: {}
        )
        WorkIosPhonePreviewActionsBar(
          expoPreview: AppleDeviceStatusExpoPreview(active: false, running: true, sdkMajor: 51, projectName: "legacy-app", compatibleWithAppStoreExpoGo: false),
          appDropShare: nil, opening: [], offerExpoGo: false, onOpenExpoGo: {}, onOpenAppDrop: {}
        )
      }
      .padding(16)
    }
    .background(ADEColor.pageBackground)
  }
}
#endif

/// Android view inside `WorkUnifiedToolsDrawer`: Source Switcher + Live Stage.
struct WorkAndroidDeviceToolTabView: View {
  let laneId: String
  let sessionId: String
  let remoteDevices: [WorkRemoteWorkDevice]
  var liveStreams: [WorkNowLiveStreamItem] = []
  let onOpenLiveStage: (LiveStage.Seed, String) -> Void
  let onAskAgent: (String) -> Void

  @ObservedObject private var sourcesStore = WorkChatDeviceSourcesStore.shared
  @Environment(\.scenePhase) private var scenePhase
  @State private var androidStatus: AndroidDeviceStatus?
  @State private var androidStatusLaneId: String = ""
  @State private var loading = true

  private var syncService: SyncService? { SyncService.shared }
  private var liveStreamHint: WorkNowLiveStreamItem? {
    liveStreams.first(where: { $0.unifiedTab == .android })
  }

  private var targetResolution: WorkDrawerTargetResolution {
    guard let syncService else { return .unsupportedLocal(machineName: "", hasAlternatives: false) }
    return workDrawerResolveTarget(
      kind: .android,
      chosen: sourcesStore.choice(for: .android, sessionId: sessionId),
      chatLaneId: laneId,
      sessionId: sessionId,
      remoteDevices: remoteDevices,
      liveStreams: liveStreams,
      preferLocal: sourcesStore.isExplicitLocal(for: .android, sessionId: sessionId),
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
    if case .lane(let targetLane, _, _) = targetResolution,
       hintMatchesTarget(targetLane),
       liveStreamHint?.isAgentActive == true {
      return "Using emulator"
    }
    return nil
  }

  private var pollTaskId: String {
    guard scenePhase == .active else { return "inactive" }
    switch targetResolution {
    case .lane(let targetLane, _, _): return "\(sessionId)|android|\(targetLane)"
    case .pendingRemote(_, let name): return "\(sessionId)|pending|\(name)"
    case .unsupportedLocal(let name, _): return "\(sessionId)|unsupported|\(name)"
    case .cloudIphone: return "\(sessionId)|none"
    }
  }

  var body: some View {
    VStack(spacing: 0) {
      let expandLane: String? = {
        if case .lane(let targetLane, _, _) = targetResolution,
           androidStatus.flatMap({ androidDeviceState($0) }) == "booted" || hintMatchesTarget(targetLane) {
          return targetLane
        }
        return nil
      }()
      let label: String? = {
        switch targetResolution {
        case .lane(let targetLane, _, _):
          return androidStatus.map { androidDeviceDisplayName($0) }
            ?? (hintMatchesTarget(targetLane) ? liveStreamHint?.title : nil)
        case .pendingRemote(_, let name), .unsupportedLocal(let name, _):
          return name
        case .cloudIphone:
          return nil
        }
      }()

      WorkDrawerDeviceHeaderBar(
        kind: .android,
        sessionId: sessionId,
        laneId: laneId,
        agentActivity: resolvedAgentActivity,
        deviceLabel: label,
        remoteDevices: remoteDevices,
        resolvedTarget: targetResolution,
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
      case .pendingRemote(_, let machineName):
        WorkToolStateView(
          tab: .android,
          title: "Ready on \(machineName)",
          subtitle: "No Android emulator is running on \(machineName) for this chat yet. Ask the agent to boot one and it will stream live here.",
          primaryTitle: "Ask agent to start",
          primarySymbol: "sparkles",
          onPrimary: { onAskAgent("Please start the Android emulator on \(machineName) for this lane.") }
        )
      case .unsupportedLocal(let machineName, _):
        WorkToolStateView(
          tab: .android,
          title: "Android Emulator unavailable",
          subtitle: "No compatible Android host is connected for \(machineName). Pick another computer from the Source menu above."
        )
      case .cloudIphone:
        WorkToolStateView(
          tab: .android,
          title: "Android Emulator unavailable",
          subtitle: "Pick a connected computer from the Source menu above to run an Android emulator."
        )
      case .lane(let targetLane, let machineName, _):
        let matchedAndroid = androidStatusLaneId == targetLane ? androidStatus : nil
        // The viewer draws the boot too, then carries on into the picture.
        let isUp = ["booted", "starting"].contains(androidDeviceState(matchedAndroid)) || hintMatchesTarget(targetLane)
        if isUp {
          #if DEBUG
          let preview: AndroidDeviceViewerPreview? = {
            if case .android(let p)? = WorkSessionDestinationView.fixtureStagePreview(.android) { return p }
            return nil
          }()
          AndroidDeviceViewer(
            laneId: targetLane,
            chatSessionId: sessionId,
            initialStatus: matchedAndroid,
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
            initialStatus: matchedAndroid,
            presentation: .pane(.beside),
            chromeInsets: EdgeInsets()
          )
          .id(targetLane)
          .environment(\.liveStageTransparentBackdrop, true)
          .environment(\.liveStageEmbeddedInDrawer, true)
          #endif
        } else {
          WorkToolStateView(
            tab: .android,
            title: loading && androidStatus == nil ? "Checking emulator…" : "Android Emulator",
            subtitle: "No Android emulator is running on \(machineName) yet.",
            loading: loading && androidStatus == nil,
            primaryTitle: "Open emulator viewer",
            primarySymbol: "play.fill",
            onPrimary: { onOpenLiveStage(.android(androidStatus), targetLane) }
          )
        }
      }
    }
    .task(id: pollTaskId) {
      guard scenePhase == .active, let syncService else { return }
      guard case .lane(let targetLane, _, _) = targetResolution, !targetLane.isEmpty else {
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

/// Desktop / Lane Screen view inside `WorkUnifiedToolsDrawer`: Source Switcher + Live Stage.
struct WorkDesktopDeviceToolTabView: View {
  let laneId: String
  let sessionId: String
  let remoteDevices: [WorkRemoteWorkDevice]
  var liveStreams: [WorkNowLiveStreamItem] = []
  let onOpenLiveStage: (LiveStage.Seed, String) -> Void
  let onAskAgent: (String) -> Void

  @ObservedObject private var sourcesStore = WorkChatDeviceSourcesStore.shared

  private var syncService: SyncService? { SyncService.shared }
  private var liveStreamHint: WorkNowLiveStreamItem? {
    liveStreams.first(where: { $0.unifiedTab == .desktop })
  }

  private var targetResolution: WorkDrawerTargetResolution {
    guard let syncService else { return .unsupportedLocal(machineName: "", hasAlternatives: false) }
    return workDrawerResolveTarget(
      kind: .screen,
      chosen: sourcesStore.choice(for: .screen, sessionId: sessionId),
      chatLaneId: laneId,
      sessionId: sessionId,
      remoteDevices: remoteDevices,
      liveStreams: liveStreams,
      preferLocal: sourcesStore.isExplicitLocal(for: .screen, sessionId: sessionId),
      syncService: syncService
    )
  }

  private func hintMatchesTarget(_ targetLane: String) -> Bool {
    guard case .macDesktop(let hintLane, _, _) = liveStreamHint?.kind else { return false }
    let resolvedHint = hintLane.isEmpty ? laneId : hintLane
    return resolvedHint == targetLane
  }

  private var platformLabel: String? {
    if case .macDesktop(_, _, let p) = liveStreamHint?.kind { return p }
    return nil
  }

  private var resolvedAgentActivity: String? {
    if case .lane(let targetLane, _, _) = targetResolution,
       hintMatchesTarget(targetLane),
       liveStreamHint?.isAgentActive == true {
      return "Driving desktop"
    }
    return nil
  }

  var body: some View {
    VStack(spacing: 0) {
      let expandLane: String? = {
        if case .lane(let targetLane, _, _) = targetResolution { return targetLane }
        return nil
      }()
      let label: String = {
        switch targetResolution {
        case .lane(_, let name, _), .pendingRemote(_, let name), .unsupportedLocal(let name, _):
          return name
        case .cloudIphone:
          return ""
        }
      }()

      WorkDrawerDeviceHeaderBar(
        kind: .screen,
        sessionId: sessionId,
        laneId: laneId,
        agentActivity: resolvedAgentActivity,
        deviceLabel: label,
        remoteDevices: remoteDevices,
        resolvedTarget: targetResolution,
        accentColor: WorkUnifiedToolTab.desktop.haloColor(platformLabel: platformLabel),
        showExpand: expandLane != nil && hintMatchesTarget(expandLane ?? ""),
        onExpand: {
          if let expandLane {
            onOpenLiveStage(.macDesktop(nil), expandLane)
          }
        },
        onSwitchSource: { _ in },
        onAskAgent: onAskAgent
      )

      switch targetResolution {
      case .pendingRemote(_, let machineName):
        WorkToolStateView(
          tab: .desktop,
          title: "Ready on \(machineName)",
          subtitle: "No desktop screen is running on \(machineName) for this chat yet. Ask the agent to use it and it will stream live here.",
          platformLabel: platformLabel,
          primaryTitle: "Ask agent to start",
          primarySymbol: "sparkles",
          onPrimary: { onAskAgent("Please start the lane desktop screen on \(machineName).") }
        )
      case .unsupportedLocal(let machineName, _):
        WorkToolStateView(
          tab: .desktop,
          title: "Desktop screen unavailable",
          subtitle: "No desktop screen host is reachable for \(machineName).",
          platformLabel: platformLabel
        )
      case .cloudIphone:
        WorkToolStateView(
          tab: .desktop,
          title: "Desktop screen unavailable",
          subtitle: "Pick a connected computer from the Source menu above to view its desktop screen.",
          platformLabel: platformLabel
        )
      case .lane(let targetLane, _, _):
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

/// App Control view inside `WorkUnifiedToolsDrawer`: mounts `AppControlViewer`
/// directly when attached/streaming (no extra card + Watch step!).
struct WorkAppControlDeviceToolTabView: View {
  let laneId: String
  let sessionId: String
  let remoteDevices: [WorkRemoteWorkDevice]
  var liveStreams: [WorkNowLiveStreamItem] = []
  let onOpenLiveStage: (LiveStage.Seed, String) -> Void
  let onAskAgent: (String) -> Void

  @ObservedObject private var sourcesStore = WorkChatDeviceSourcesStore.shared

  private var syncService: SyncService? { SyncService.shared }
  private var liveStreamHint: WorkNowLiveStreamItem? {
    liveStreams.first(where: { $0.unifiedTab == .appControl })
  }

  private var targetResolution: WorkDrawerTargetResolution {
    guard let syncService else { return .unsupportedLocal(machineName: "", hasAlternatives: false) }
    return workDrawerResolveTarget(
      kind: .app,
      chosen: sourcesStore.choice(for: .app, sessionId: sessionId),
      chatLaneId: laneId,
      sessionId: sessionId,
      remoteDevices: remoteDevices,
      liveStreams: liveStreams,
      preferLocal: sourcesStore.isExplicitLocal(for: .app, sessionId: sessionId),
      syncService: syncService
    )
  }

  private func hintMatchesTarget(_ targetLane: String) -> Bool {
    guard case .appControl(let hintLane) = liveStreamHint?.kind else { return false }
    let resolvedHint = hintLane.isEmpty ? laneId : hintLane
    return resolvedHint == targetLane
  }

  var body: some View {
    VStack(spacing: 0) {
      let expandLane: String? = {
        if case .lane(let targetLane, _, _) = targetResolution, hintMatchesTarget(targetLane) {
          return targetLane
        }
        return nil
      }()
      let label: String = {
        switch targetResolution {
        case .lane(_, let name, _), .pendingRemote(_, let name), .unsupportedLocal(let name, _):
          return name
        case .cloudIphone:
          return ""
        }
      }()

      WorkDrawerDeviceHeaderBar(
        kind: .app,
        sessionId: sessionId,
        laneId: laneId,
        agentActivity: nil,
        deviceLabel: label,
        remoteDevices: remoteDevices,
        resolvedTarget: targetResolution,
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
      case .pendingRemote(_, let machineName):
        WorkToolStateView(
          tab: .appControl,
          title: "Ready on \(machineName)",
          subtitle: "No App Control session is running on \(machineName) for this chat yet. Ask the agent to launch an app there."
        )
      case .unsupportedLocal(let machineName, _):
        WorkToolStateView(
          tab: .appControl,
          title: "App Control unavailable",
          subtitle: "App Control isn't available on \(machineName) for this chat."
        )
      case .cloudIphone:
        WorkToolStateView(
          tab: .appControl,
          title: "App Control unavailable",
          subtitle: "Pick a connected computer from the Source menu above to stream App Control."
        )
      case .lane(let targetLane, _, _):
        if hintMatchesTarget(targetLane), syncService?.supportsAppControlStream(laneId: targetLane) == true {
          #if DEBUG
          let preview: AppControlViewerPreview? = {
            if case .appControl(let p)? = WorkSessionDestinationView.fixtureStagePreview(.appControl) { return p }
            return nil
          }()
          AppControlViewer(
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
          AppControlViewer(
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
          WorkToolsSheet(laneId: targetLane, tool: .appControl, embedded: true)
            .id(targetLane)
        }
      }
    }
  }
}

// MARK: - Isolated Duo Pane Leaf Hosts (Zero Chat-Transcript Invalidation)

/// Leaf observer wrapping `WorkToolsPickerGridView` inside `DuoToolsPane` so
/// live-stream status ticks refresh only the Bento grid and never invalidate
/// `WorkSessionDestinationView.body`.
struct WorkDuoToolsGridHost: View {
  let laneId: String
  let sessionId: String
  let lanes: [LaneSummary]
  @ObservedObject var livePillStore: WorkNowLivePillStore
  let context: WorkToolsGridContext
  let remoteDevices: [WorkRemoteWorkDevice]
  let onPickTab: (WorkUnifiedToolTab) -> Void

  private var machineName: String {
    SyncService.shared?.laneMachineName(laneId: laneId) ?? ""
  }

  var body: some View {
    WorkToolsPickerGridView(
      laneId: laneId,
      sessionId: sessionId,
      lanes: lanes,
      snapshot: livePillStore.snapshot,
      machineName: machineName,
      context: context,
      remoteDevices: remoteDevices,
      onPickTab: onPickTab
    )
  }
}

/// Leaf observer resolving the authoritative device target (local, remote Mac,
/// or DAEX Cloud iPhone) inside `DuoToolsPane` via `workDrawerResolveTarget`.
/// Keeps `WorkChatDeviceSourcesStore` & `WorkNowLivePillStore` subscriptions
/// completely isolated from the chat transcript.
struct WorkDuoResolvedDeviceHost: View {
  let kind: WorkDeviceKind
  let tab: WorkUnifiedToolTab
  let chatLaneId: String
  let sessionId: String
  let remoteDevices: [WorkRemoteWorkDevice]
  @ObservedObject var livePillStore: WorkNowLivePillStore
  let overrideLaneId: String?
  var onClearOverride: (() -> Void)? = nil
  let onAskAgent: (String) -> Void
  let onResolvedLane: (String, Bool) -> AnyView
  let onResolvedCloudIphone: () -> AnyView

  @ObservedObject private var sourcesStore = WorkChatDeviceSourcesStore.shared

  private var resolution: WorkDrawerTargetResolution {
    #if DEBUG
    if WorkRootPreviewFixture.active != nil {
      return .lane(overrideLaneId ?? chatLaneId, machineName: "Mac Studio", isRemote: false)
    }
    #endif
    guard let syncService = SyncService.shared else {
      return .lane(overrideLaneId ?? chatLaneId, machineName: "", isRemote: false)
    }
    return workDrawerResolveTarget(
      kind: kind,
      chosen: sourcesStore.choice(for: kind, sessionId: sessionId),
      chatLaneId: chatLaneId,
      sessionId: sessionId,
      remoteDevices: remoteDevices,
      liveStreams: livePillStore.snapshot.streams,
      overrideLaneId: overrideLaneId,
      preferLocal: sourcesStore.isExplicitLocal(for: kind, sessionId: sessionId),
      syncService: syncService
    )
  }

  var body: some View {
    Group {
      switch resolution {
      case .lane(let targetLane, _, let isRemote):
        onResolvedLane(targetLane, isRemote)
      case .cloudIphone:
        onResolvedCloudIphone()
      case .pendingRemote(_, let machineName):
        setupPane(
          title: "Ready on \(machineName)",
          subtitle: "No \(kind.noun) is running on \(machineName) for this chat yet. Ask the agent to start one and it will stream live here.",
          primaryTitle: "Ask agent to start",
          primarySymbol: "sparkles",
          onPrimary: {
            onAskAgent("Please start the \(kind.noun) on \(machineName) for this lane.")
          }
        )
      case .unsupportedLocal(let machineName, let hasAlternatives):
        setupPane(
          title: kind == .ios ? "Choose a Mac for iOS" : "\(tab.title) unavailable",
          subtitle: kind == .ios
            ? (hasAlternatives
              ? "This chat runs on \(machineName.isEmpty ? "a non-macOS computer" : machineName). Pick a paired Mac or \(Brand.cloudName) iPhone from Source above."
              : "This chat runs on \(machineName.isEmpty ? "a non-macOS computer" : machineName). Pair a Mac or enable \(Brand.cloudName) iPhone to stream iOS simulators.")
            : "This chat's computer (\(machineName)) cannot host \(tab.title). Choose another computer from Source above.",
          primaryTitle: nil,
          primarySymbol: nil,
          onPrimary: nil
        )
      }
    }
    .task(id: sessionId) {
      if let syncService = SyncService.shared {
        await sourcesStore.loadIfNeeded(sessionId: sessionId, using: syncService)
      }
    }
  }

  private func setupPane(
    title: String,
    subtitle: String,
    primaryTitle: String?,
    primarySymbol: String?,
    onPrimary: (() -> Void)?
  ) -> some View {
    ZStack {
      WorkToolsPickerBackdropView()
      VStack(spacing: 0) {
        WorkDeviceSourceBar(
          kind: kind,
          sessionId: sessionId,
          laneId: chatLaneId,
          remoteDevices: remoteDevices,
          resolvedTarget: resolution,
          accentColor: tab.accentColor,
          onSwitchSource: { _ in onClearOverride?() },
          onAskAgent: onAskAgent
        )
        .padding(.horizontal, 14)
        .padding(.top, 10)
        WorkToolStateView(
          tab: tab,
          title: title,
          subtitle: subtitle,
          primaryTitle: primaryTitle,
          primarySymbol: primarySymbol,
          onPrimary: onPrimary
        )
      }
    }
  }
}
