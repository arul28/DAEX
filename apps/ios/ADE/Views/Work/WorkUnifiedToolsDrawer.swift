import SwiftUI
import UIKit

// MARK: - Unified Work Tool Tab Model (Shared by iPhone Drawer & Duo/iPad Pane)
//
// Exact Desktop tool order & brand marks:
//   Git · Files · Proof · iOS · Android · Desktop · Browser · App Control
//
// Performance contract:
// - Tabs are strictly LAZY-MOUNTED (`switch selectedTab`, never pre-mounted `TabView`).
// - Only the active tab holds live frames, WebViews, or poll tasks.
// - Switching tabs immediately tears down the previous tab and cancels its tasks.

enum WorkUnifiedToolTab: String, CaseIterable, Identifiable, Hashable {
  case git
  case files
  case proof
  case ios
  case android
  case desktop
  case browser
  case appControl

  var id: String { rawValue }

  var title: String {
    switch self {
    case .git: return "Git"
    case .files: return "Files"
    case .proof: return "Proof"
    case .ios: return "iOS"
    case .android: return "Android"
    case .desktop: return "Desktop"
    case .browser: return "Browser"
    case .appControl: return "App Control"
    }
  }

  /// Brand accent matching Desktop `WORK_TOOL_DEFINITIONS` / `BRAND_COLORS`.
  var accentColor: Color {
    switch self {
    case .git: return Color(red: 240.0 / 255.0, green: 80.0 / 255.0, blue: 50.0 / 255.0)     // #F05032 Git orange
    case .files: return Color(red: 251.0 / 255.0, green: 191.0 / 255.0, blue: 36.0 / 255.0)  // #FBBF24
    case .proof: return Color(red: 52.0 / 255.0, green: 211.0 / 255.0, blue: 153.0 / 255.0)  // #34D399
    case .ios: return Color(red: 96.0 / 255.0, green: 165.0 / 255.0, blue: 250.0 / 255.0)    // #60A5FA
    case .android: return Color(red: 61.0 / 255.0, green: 220.0 / 255.0, blue: 132.0 / 255.0)// #3DDC84 Android green
    case .desktop: return Color(red: 244.0 / 255.0, green: 114.0 / 255.0, blue: 182.0 / 255.0)// #F472B6
    case .browser: return Color(red: 34.0 / 255.0, green: 211.0 / 255.0, blue: 238.0 / 255.0)// #22D3EE
    case .appControl: return Color(red: 167.0 / 255.0, green: 139.0 / 255.0, blue: 250.0 / 255.0)// #A78BFA
    }
  }

  var symbolName: String {
    switch self {
    case .git: return "arrow.triangle.branch"
    case .files: return "folder.fill"
    case .proof: return "photo.on.rectangle.angled"
    case .ios: return "apple.logo"
    case .android: return "smartphone"
    case .desktop: return "desktopcomputer"
    case .browser: return "globe"
    case .appControl: return "macwindow"
    }
  }

  var deviceKind: WorkDeviceKind? {
    switch self {
    case .ios: return .ios
    case .android: return .android
    case .desktop: return .screen
    case .appControl: return .app
    case .git, .files, .proof, .browser: return nil
    }
  }

  var duoToolTab: DuoToolTab {
    switch self {
    case .git: return .git
    case .files: return .files
    case .proof: return .proof
    case .ios: return .simulator
    case .android: return .android
    case .desktop: return .macDesktop
    case .browser: return .browser
    case .appControl: return .appControl
    }
  }

  init?(duoToolTab: DuoToolTab) {
    switch duoToolTab {
    case .git: self = .git
    case .files: self = .files
    case .proof: self = .proof
    case .simulator, .cloudIphone: self = .ios
    case .android: self = .android
    case .macDesktop: self = .desktop
    case .browser: self = .browser
    case .appControl: self = .appControl
    case .chatInfo, .pr, .createPr: return nil
    }
  }
}

// MARK: - Desktop-Matching Brand Marks

/// Renders each tool's exact Desktop mark (Apple logo, Android head, Git branch,
/// Files folder, Proof frames, Desktop monitor, Browser globe, App Control window).
struct WorkToolBrandMarkView: View {
  let tab: WorkUnifiedToolTab
  var size: CGFloat = 14
  var colored: Bool = true

  var body: some View {
    Group {
      if tab == .android {
        AndroidHeadBrandShape()
          .fill(colored ? tab.accentColor : Color.primary)
          .frame(width: size * 1.15, height: size * 0.88)
      } else {
        Image(systemName: tab.symbolName)
          .font(.system(size: size, weight: .semibold))
          .foregroundStyle(colored ? tab.accentColor : Color.primary)
      }
    }
    .frame(width: size + 4, height: size + 4)
    .accessibilityHidden(true)
  }
}

/// Simple Icons Android head silhouette matching Desktop's `workToolBrandMarks.tsx`.
private struct AndroidHeadBrandShape: Shape {
  func path(in rect: CGRect) -> Path {
    let w = rect.width
    let h = rect.height
    var path = Path()
    // Dome
    path.addArc(
      center: CGPoint(x: w * 0.5, y: h * 0.85),
      radius: w * 0.44,
      startAngle: .degrees(180),
      endAngle: .degrees(0),
      clockwise: false
    )
    path.closeSubpath()
    // Left antenna
    var leftAntenna = Path()
    leftAntenna.move(to: CGPoint(x: w * 0.30, y: h * 0.34))
    leftAntenna.addLine(to: CGPoint(x: w * 0.20, y: h * 0.08))
    path.addPath(leftAntenna.strokedPath(StrokeStyle(lineWidth: max(1.4, w * 0.09), lineCap: .round)))
    // Right antenna
    var rightAntenna = Path()
    rightAntenna.move(to: CGPoint(x: w * 0.70, y: h * 0.34))
    rightAntenna.addLine(to: CGPoint(x: w * 0.80, y: h * 0.08))
    path.addPath(rightAntenna.strokedPath(StrokeStyle(lineWidth: max(1.4, w * 0.09), lineCap: .round)))
    return path
  }
}

// MARK: - Horizontal Tool Tab Strip (Shared by iPhone Drawer & DuoToolsPane)

struct WorkToolsTabStrip: View {
  @Binding var selectedTab: WorkUnifiedToolTab
  var activeTabs: Set<WorkUnifiedToolTab> = []
  var proofCount: Int = 0
  var onSelect: ((WorkUnifiedToolTab) -> Void)? = nil

  var body: some View {
    ScrollViewReader { proxy in
      ScrollView(.horizontal, showsIndicators: false) {
        HStack(spacing: 6) {
          ForEach(WorkUnifiedToolTab.allCases) { tab in
            let isSelected = selectedTab == tab
            let isLive = activeTabs.contains(tab)
            Button {
              ADEHaptics.light()
              selectedTab = tab
              onSelect?(tab)
            } label: {
              HStack(spacing: 5) {
                WorkToolBrandMarkView(tab: tab, size: 13, colored: isSelected || isLive)
                Text(tab.title)
                  .font(.caption.weight(isSelected ? .semibold : .medium))
                  .foregroundStyle(isSelected ? ADEColor.textPrimary : ADEColor.textSecondary)
                  .lineLimit(1)
                if tab == .proof && proofCount > 0 {
                  Text("\(proofCount)")
                    .font(.system(size: 10, weight: .bold).monospacedDigit())
                    .foregroundStyle(isSelected ? tab.accentColor : ADEColor.textMuted)
                    .padding(.horizontal, 4)
                    .padding(.vertical, 1)
                    .background(tab.accentColor.opacity(0.16), in: Capsule())
                } else if isLive {
                  Circle()
                    .fill(tab.accentColor)
                    .frame(width: 6, height: 6)
                }
              }
              .padding(.horizontal, 10)
              .padding(.vertical, 7)
              .background(
                isSelected ? tab.accentColor.opacity(0.16) : ADEColor.surfaceBackground.opacity(0.65),
                in: Capsule(style: .continuous)
              )
              .overlay(
                Capsule(style: .continuous)
                  .strokeBorder(
                    isSelected ? tab.accentColor.opacity(0.55) : ADEColor.border.opacity(0.4),
                    lineWidth: 1
                  )
              )
            }
            .buttonStyle(.plain)
            .id(tab)
            .accessibilityLabel(isLive ? "\(tab.title), active" : tab.title)
            .accessibilityAddTraits(isSelected ? .isSelected : [])
            .accessibilityIdentifier("WorkToolsDrawer.Tab.\(tab.rawValue)")
          }
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 8)
      }
      .clipped()
      .onChange(of: selectedTab) { _, tab in
        withAnimation(.easeOut(duration: 0.2)) {
          proxy.scrollTo(tab, anchor: .center)
        }
      }
    }
    .background(ADEColor.pageBackground)
    .overlay(alignment: .bottom) {
      Divider().opacity(0.5)
    }
  }
}

// MARK: - Unified Work Tools Drawer (iPhone Sheet)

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
  let initialTab: WorkUnifiedToolTab
  let onOpenLiveStage: (LiveStage.Seed, String) -> Void
  let onAskAgent: (String) -> Void

  @ObservedObject private var syncPublishes = SyncMenuSafePublisher.shared
  @ObservedObject private var pillStoreObserver: WorkNowLivePillStore
  @Environment(\.dismiss) private var dismiss
  @State private var selectedTab: WorkUnifiedToolTab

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
    initialTab: WorkUnifiedToolTab,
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
    self.initialTab = initialTab
    _selectedTab = State(initialValue: initialTab)
    self.onOpenLiveStage = onOpenLiveStage
    self.onAskAgent = onAskAgent
  }

  var body: some View {
    NavigationStack {
      VStack(spacing: 0) {
        WorkToolsTabStrip(
          selectedTab: $selectedTab,
          activeTabs: pillStoreObserver.snapshot.activeToolTabs,
          proofCount: artifacts.count
        )
        // Strictly lazy-mounted: ONLY the selected tab is in the view hierarchy.
        // Switching tabs immediately unmounts the previous tab and cancels all
        // polling tasks and WebViews.
        activeTabContent
          .id(selectedTab)
          .frame(maxWidth: .infinity, maxHeight: .infinity)
      }
      .background(ADEColor.pageBackground)
      .navigationTitle("Tools")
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

  @ViewBuilder
  private var activeTabContent: some View {
    switch selectedTab {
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

// MARK: - Embedded Git Tab

struct WorkDrawerGitTabView: View {
  let laneId: String
  let lanes: [LaneSummary]

  @ObservedObject private var syncPublishes = SyncMenuSafePublisher.shared
  private var syncService: SyncService { syncPublishes.service }

  private var laneSummary: LaneSummary? {
    let trimmed = laneId.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return nil }
    if let match = lanes.first(where: { $0.id == trimmed }) { return match }
    if let parsed = workParseRemoteLaneId(trimmed),
       let match = lanes.first(where: { $0.id == parsed.laneId }) {
      return match
    }
    return nil
  }

  private var snapshot: LaneListSnapshot? {
    guard let lane = laneSummary else { return nil }
    return LaneListSnapshot(
      lane: lane,
      runtime: LaneRuntimeSummary(bucket: "idle", runningCount: 0, awaitingInputCount: 0, endedCount: 0, sessionCount: 0),
      conflictStatus: nil,
      stateSnapshot: nil
    )
  }

  var body: some View {
    if let snapshot {
      LaneDetailScreen(
        laneId: laneId,
        initialSnapshot: snapshot,
        allLaneSnapshots: lanes.map {
          LaneListSnapshot(
            lane: $0,
            runtime: LaneRuntimeSummary(bucket: "idle", runningCount: 0, awaitingInputCount: 0, endedCount: 0, sessionCount: 0),
            conflictStatus: nil,
            stateSnapshot: nil
          )
        },
        initialSection: .git,
        showsBackButton: false,
        embedded: true,
        machineName: syncService.laneMachineName(laneId: laneId),
        onRefreshRoot: {}
      )
    } else {
      ADEEmptyStateView(
        symbol: "arrow.triangle.branch",
        title: "No Git lane",
        message: "This chat has no Git worktree lane attached."
      )
    }
  }
}

// MARK: - Device Tool Tabs (Lazy-polled ONLY while visible & active)

/// iOS tab inside the Unified Work Tools Drawer & Duo pane:
/// Unified Source Switcher (Local Mac Simulator · Remote Mac Simulators · DAEX Cloud iPhone)
/// + live status card + one-tap launch into edge-to-edge `LiveStage`.
struct WorkIosDeviceToolTabView: View {
  let laneId: String
  let sessionId: String
  let remoteDevices: [WorkRemoteWorkDevice]
  var liveStreamHint: WorkNowLiveStreamItem? = nil
  let onOpenLiveStage: (LiveStage.Seed, String) -> Void
  let onAskAgent: (String) -> Void

  @ObservedObject private var syncPublishes = SyncMenuSafePublisher.shared
  @ObservedObject private var sourcesStore = WorkChatDeviceSourcesStore.shared
  @ObservedObject private var accountStore = AccountCloudStore.shared
  @Environment(\.scenePhase) private var scenePhase

  @State private var appleStatus: AppleDeviceStatus?
  @State private var cloudStatus: CloudIphoneStatus?
  @State private var loading = true
  @State private var startingCloud = false
  @State private var stoppingCloud = false
  @State private var actionError: String?

  private var syncService: SyncService { syncPublishes.service }
  private var chosen: WorkDeviceSourceChoice? { sourcesStore.choice(for: .ios, sessionId: sessionId) }
  private var isCloudSelected: Bool { chosen?.isCloud == true }
  private var activeTargetLaneId: String {
    guard case .machine(let machineKey, _, _)? = chosen else { return laneId }
    if let dev = remoteDevices.first(where: { $0.machineKey.lowercased() == machineKey.lowercased() }),
       let remoteLane = syncService.registerRemoteWorkCopyLane(dev) {
      return remoteLane
    }
    return laneId
  }

  private var pollKey: String {
    guard scenePhase == .active else { return "inactive" }
    return "\(sessionId)|\(activeTargetLaneId)|\(isCloudSelected ? "cloud" : "sim")"
  }

  var body: some View {
    ScrollView {
      VStack(alignment: .leading, spacing: 14) {
        WorkDeviceSourceBar(
          kind: .ios,
          sessionId: sessionId,
          laneId: laneId,
          agentActivity: appleDeviceOwnerLabel(appleStatus?.owner).map { "Using simulator (\($0))" },
          deviceLabel: isCloudSelected
            ? cloudIphoneDeviceName(cloudStatus?.phone?.device)
            : appleStatus?.device?.name,
          remoteDevices: remoteDevices,
          accentColor: WorkUnifiedToolTab.ios.accentColor,
          onSwitchSource: { _ in
            loading = true
            actionError = nil
          },
          onAskAgent: onAskAgent
        )

        if let actionError {
          ADESettingsNotice(message: actionError, tone: .warn)
        }

        if isCloudSelected {
          cloudIphoneCard
        } else {
          simulatorCard
        }
      }
      .padding(16)
    }
    .background(ADEColor.pageBackground)
    .task(id: pollKey) {
      guard scenePhase == .active else { return }
      await refresh()
      while !Task.isCancelled {
        try? await Task.sleep(for: .seconds(isCloudSelected ? 10 : 5))
        guard !Task.isCancelled else { return }
        await refresh()
      }
    }
  }

  @ViewBuilder
  private var simulatorCard: some View {
    let hintName: String? = {
      guard case .simulator = liveStreamHint?.kind else { return nil }
      return liveStreamHint?.title
    }()
    let deviceName = appleDeviceRunningName(appleStatus) ?? appleStatus?.device?.name ?? hintName ?? "Apple Simulator"
    let isUp = appleDeviceRunningName(appleStatus) != nil || hintName != nil
    ADEKitCard(
      title: deviceName,
      hint: isUp ? "Running on \(syncService.laneMachineName(laneId: activeTargetLaneId))" : "Off on \(syncService.laneMachineName(laneId: activeTargetLaneId))"
    ) {
      VStack(alignment: .leading, spacing: 12) {
        if loading && appleStatus == nil && hintName == nil {
          HStack(spacing: 8) {
            ProgressView()
            Text("Checking simulator…")
              .font(.footnote)
              .foregroundStyle(ADEColor.textSecondary)
          }
        } else if isUp {
          HStack(spacing: 8) {
            ADEKitDot(tone: .ok, size: 7)
            Text(appleStatus?.stream?.running == true || hintName != nil ? "Streaming live" : "Booted and ready")
              .font(.subheadline.weight(.medium))
              .foregroundStyle(ADEColor.textPrimary)
          }
          Button {
            ADEHaptics.light()
            onOpenLiveStage(.simulator(appleStatus), activeTargetLaneId)
          } label: {
            Label("Open live screen", systemImage: "iphone")
          }
          .buttonStyle(ADEKitButtonStyle(prominent: true, wide: true))
          .accessibilityIdentifier("WorkToolsDrawer.iOS.OpenLiveStage")
        } else {
          Text("No simulator is running in this lane yet. Ask the agent to boot one, or switch Source above to \(Brand.cloudName) iPhone.")
            .font(.footnote)
            .foregroundStyle(ADEColor.textSecondary)
            .fixedSize(horizontal: false, vertical: true)
          Button {
            ADEHaptics.light()
            onOpenLiveStage(.simulator(appleStatus), activeTargetLaneId)
          } label: {
            Label("Open simulator viewer", systemImage: "iphone")
          }
          .buttonStyle(ADEKitButtonStyle(wide: true))
        }
      }
    }
  }

  @ViewBuilder
  private var cloudIphoneCard: some View {
    let words = CloudBalanceWords(accountStore.account)
    let isReady = cloudStatus?.isReady == true
    let isStarting = cloudStatus?.isStarting == true || startingCloud
    let deviceName = cloudIphoneDeviceName(cloudStatus?.phone?.device)

    ADEKitCard(
      title: "\(Brand.cloudName) iPhone",
      hint: isReady ? "\(deviceName) · Live" : (isStarting ? "Starting \(deviceName)…" : "Off")
    ) {
      VStack(alignment: .leading, spacing: 12) {
        if loading && cloudStatus == nil {
          HStack(spacing: 8) {
            ProgressView()
            Text("Checking \(Brand.cloudName) iPhone…")
              .font(.footnote)
              .foregroundStyle(ADEColor.textSecondary)
          }
        } else if isReady {
          HStack(spacing: 8) {
            ADEKitDot(tone: .ok, size: 7)
            Text(deviceName)
              .font(.subheadline.weight(.semibold))
              .foregroundStyle(ADEColor.textPrimary)
            Spacer()
            if let minutes = cloudStatus?.minutes {
              Text(words.phoneLeft(minutes).text)
                .font(.caption.monospacedDigit())
                .foregroundStyle(ADEColor.textSecondary)
            }
          }
          Button {
            ADEHaptics.light()
            onOpenLiveStage(.cloudIphone(cloudStatus), laneId)
          } label: {
            Label("Open \(Brand.cloudName) iPhone full screen", systemImage: "iphone.gen3")
          }
          .buttonStyle(ADEKitButtonStyle(prominent: true, wide: true))
          .accessibilityIdentifier("WorkToolsDrawer.CloudIphone.OpenLiveStage")

          Button {
            ADEHaptics.light()
            Task { await stopCloudPhone() }
          } label: {
            Label(stoppingCloud ? "Stopping…" : "Stop phone", systemImage: "stop.fill")
          }
          .buttonStyle(ADEKitButtonStyle(tone: .crit, wide: true))
          .disabled(stoppingCloud)
        } else if isStarting {
          HStack(spacing: 10) {
            ProgressView()
            Text(cloudStatus.map { cloudIphoneStartingLine($0) } ?? "Starting \(deviceName)…")
              .font(.footnote)
              .foregroundStyle(ADEColor.textPrimary)
          }
          Button {
            ADEHaptics.light()
            onOpenLiveStage(.cloudIphone(cloudStatus), laneId)
          } label: {
            Label("Watch startup on LiveStage", systemImage: "iphone.gen3")
          }
          .buttonStyle(ADEKitButtonStyle(wide: true))
        } else {
          Text(cloudIphoneIdleRule(cloudStatus?.phone))
            .font(.caption)
            .foregroundStyle(ADEColor.textMuted)
          Button {
            ADEHaptics.light()
            Task { await startCloudPhone() }
          } label: {
            Label("Start & open \(Brand.cloudName) iPhone", systemImage: "play.fill")
          }
          .buttonStyle(ADEKitButtonStyle(prominent: true, wide: true))
          .disabled(startingCloud)
          .accessibilityIdentifier("WorkToolsDrawer.CloudIphone.Start")
        }
      }
    }
  }

  private func refresh() async {
    defer { loading = false }
    if isCloudSelected {
      guard syncService.supportsCloudIphone(sessionId: sessionId) else { return }
      if let next = try? await syncService.fetchCloudIphoneStatus(sessionId: sessionId) {
        cloudStatus = next
        CloudIphoneLiveStore.shared.noteStatus(next)
      }
    } else {
      guard syncService.supportsAppleDeviceStatus(laneId: activeTargetLaneId) else { return }
      if let next = try? await syncService.fetchAppleDeviceStatus(laneId: activeTargetLaneId) {
        appleStatus = next
      }
    }
  }

  private func startCloudPhone() async {
    startingCloud = true
    actionError = nil
    defer { startingCloud = false }
    do {
      try await syncService.startCloudIphone(sessionId: sessionId)
      await refresh()
      onOpenLiveStage(.cloudIphone(cloudStatus), laneId)
    } catch {
      actionError = SyncUserFacingError.message(for: error)
      ADEHaptics.error()
    }
  }

  private func stopCloudPhone() async {
    stoppingCloud = true
    actionError = nil
    defer { stoppingCloud = false }
    do {
      _ = try await syncService.stopCloudIphone(sessionId: sessionId)
      await refresh()
      ADEHaptics.success()
    } catch {
      actionError = SyncUserFacingError.message(for: error)
      ADEHaptics.error()
    }
  }
}

/// Android tab inside the Unified Work Tools Drawer & Duo pane.
struct WorkAndroidDeviceToolTabView: View {
  let laneId: String
  let sessionId: String
  let remoteDevices: [WorkRemoteWorkDevice]
  let onOpenLiveStage: (LiveStage.Seed, String) -> Void
  let onAskAgent: (String) -> Void

  @ObservedObject private var syncPublishes = SyncMenuSafePublisher.shared
  @ObservedObject private var sourcesStore = WorkChatDeviceSourcesStore.shared
  @Environment(\.scenePhase) private var scenePhase
  @State private var androidStatus: AndroidDeviceStatus?
  @State private var loading = true

  private var syncService: SyncService { syncPublishes.service }
  private var activeTargetLaneId: String {
    guard case .machine(let machineKey, _, _)? = sourcesStore.choice(for: .android, sessionId: sessionId) else {
      return laneId
    }
    if let dev = remoteDevices.first(where: { $0.machineKey.lowercased() == machineKey.lowercased() }),
       let remoteLane = syncService.registerRemoteWorkCopyLane(dev) {
      return remoteLane
    }
    return laneId
  }

  var body: some View {
    ScrollView {
      VStack(alignment: .leading, spacing: 14) {
        WorkDeviceSourceBar(
          kind: .android,
          sessionId: sessionId,
          laneId: laneId,
          deviceLabel: androidStatus.map { androidDeviceDisplayName($0) },
          remoteDevices: remoteDevices,
          accentColor: WorkUnifiedToolTab.android.accentColor,
          onSwitchSource: { _ in loading = true },
          onAskAgent: onAskAgent
        )

        let state = androidStatus.flatMap { androidDeviceState($0) }
        let isBooted = state == "booted"
        ADEKitCard(
          title: androidStatus.map { androidDeviceDisplayName($0) } ?? "Android Emulator",
          hint: isBooted ? "Running" : (state ?? "Off")
        ) {
          VStack(alignment: .leading, spacing: 12) {
            if loading && androidStatus == nil {
              HStack(spacing: 8) {
                ProgressView()
                Text("Checking Android emulator…")
                  .font(.footnote)
                  .foregroundStyle(ADEColor.textSecondary)
              }
            } else {
              if let unavailable = androidStatus?.unavailable, !unavailable.isEmpty {
                Text(unavailable)
                  .font(.footnote)
                  .foregroundStyle(ADEColor.textSecondary)
              } else {
                HStack(spacing: 8) {
                  ADEKitDot(tone: isBooted ? .ok : .neutral, size: 7)
                  Text(isBooted ? "Booted and ready" : "Emulator is off")
                    .font(.subheadline.weight(.medium))
                    .foregroundStyle(ADEColor.textPrimary)
                }
                Button {
                  ADEHaptics.light()
                  onOpenLiveStage(.android(androidStatus), activeTargetLaneId)
                } label: {
                  Label(isBooted ? "Open live screen" : "Open Android viewer", systemImage: "smartphone")
                }
                .buttonStyle(ADEKitButtonStyle(prominent: isBooted, wide: true))
                .accessibilityIdentifier("WorkToolsDrawer.Android.OpenLiveStage")
              }
            }
          }
        }
      }
      .padding(16)
    }
    .background(ADEColor.pageBackground)
    .task(id: scenePhase == .active ? activeTargetLaneId : "inactive") {
      guard scenePhase == .active else { return }
      await refresh()
      while !Task.isCancelled {
        try? await Task.sleep(for: .seconds(5))
        guard !Task.isCancelled else { return }
        await refresh()
      }
    }
  }

  private func refresh() async {
    defer { loading = false }
    guard syncService.supportsAndroidDevice(laneId: activeTargetLaneId) else { return }
    if let next = try? await syncService.fetchAndroidDeviceStatus(laneId: activeTargetLaneId) {
      androidStatus = next
    }
  }
}

/// Desktop tab inside the Unified Work Tools Drawer & Duo pane.
struct WorkDesktopDeviceToolTabView: View {
  let laneId: String
  let sessionId: String
  let remoteDevices: [WorkRemoteWorkDevice]
  let onOpenLiveStage: (LiveStage.Seed, String) -> Void
  let onAskAgent: (String) -> Void

  @ObservedObject private var syncPublishes = SyncMenuSafePublisher.shared
  @ObservedObject private var sourcesStore = WorkChatDeviceSourcesStore.shared

  private var syncService: SyncService { syncPublishes.service }
  private var activeTargetLaneId: String {
    guard case .machine(let machineKey, _, _)? = sourcesStore.choice(for: .screen, sessionId: sessionId) else {
      return laneId
    }
    if let dev = remoteDevices.first(where: { $0.machineKey.lowercased() == machineKey.lowercased() }),
       let remoteLane = syncService.registerRemoteWorkCopyLane(dev) {
      return remoteLane
    }
    return laneId
  }

  var body: some View {
    VStack(spacing: 0) {
      WorkDeviceSourceBar(
        kind: .screen,
        sessionId: sessionId,
        laneId: laneId,
        remoteDevices: remoteDevices,
        accentColor: WorkUnifiedToolTab.desktop.accentColor,
        onAskAgent: onAskAgent
      )
      .padding(.horizontal, 16)
      .padding(.top, 12)
      .padding(.bottom, 6)

      if syncService.supportsMacDesktopStream(laneId: activeTargetLaneId) {
        Button {
          ADEHaptics.light()
          onOpenLiveStage(.macDesktop(nil), activeTargetLaneId)
        } label: {
          Label("Open full-screen desktop", systemImage: "desktopcomputer")
        }
        .buttonStyle(ADEKitButtonStyle(prominent: true, wide: true))
        .padding(.horizontal, 16)
        .padding(.bottom, 6)
        .accessibilityIdentifier("WorkToolsDrawer.Desktop.OpenLiveStage")
      }

      WorkToolsSheet(laneId: activeTargetLaneId, tool: .macDesktop, embedded: true)
        .id(activeTargetLaneId)
    }
    .background(ADEColor.pageBackground)
  }
}

/// App Control tab inside the Unified Work Tools Drawer & Duo pane.
struct WorkAppControlDeviceToolTabView: View {
  let laneId: String
  let sessionId: String
  let remoteDevices: [WorkRemoteWorkDevice]
  let onOpenLiveStage: (LiveStage.Seed, String) -> Void
  let onAskAgent: (String) -> Void

  @ObservedObject private var syncPublishes = SyncMenuSafePublisher.shared
  @ObservedObject private var sourcesStore = WorkChatDeviceSourcesStore.shared

  private var syncService: SyncService { syncPublishes.service }
  private var activeTargetLaneId: String {
    guard case .machine(let machineKey, _, _)? = sourcesStore.choice(for: .app, sessionId: sessionId) else {
      return laneId
    }
    if let dev = remoteDevices.first(where: { $0.machineKey.lowercased() == machineKey.lowercased() }),
       let remoteLane = syncService.registerRemoteWorkCopyLane(dev) {
      return remoteLane
    }
    return laneId
  }

  var body: some View {
    VStack(spacing: 0) {
      WorkDeviceSourceBar(
        kind: .app,
        sessionId: sessionId,
        laneId: laneId,
        remoteDevices: remoteDevices,
        accentColor: WorkUnifiedToolTab.appControl.accentColor,
        onAskAgent: onAskAgent
      )
      .padding(.horizontal, 16)
      .padding(.top, 12)
      .padding(.bottom, 6)

      if syncService.supportsAppControlStream {
        Button {
          ADEHaptics.light()
          onOpenLiveStage(.appControl(nil), activeTargetLaneId)
        } label: {
          Label("Open live App Control", systemImage: "macwindow")
        }
        .buttonStyle(ADEKitButtonStyle(prominent: true, wide: true))
        .padding(.horizontal, 16)
        .padding(.bottom, 6)
        .accessibilityIdentifier("WorkToolsDrawer.AppControl.OpenLiveStage")
      }

      WorkToolsSheet(laneId: activeTargetLaneId, tool: .appControl, embedded: true)
        .id(activeTargetLaneId)
    }
    .background(ADEColor.pageBackground)
  }
}
