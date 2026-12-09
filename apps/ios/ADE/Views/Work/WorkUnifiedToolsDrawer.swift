import SwiftUI

// MARK: - Unified Work Tool Tab Model (1:1 Desktop Order & Brand Marks)

/// The canonical Work Tools tabs in Desktop's exact order (`workToolCatalog.ts` /
/// `workTools.ts`): Git · Files · Proof · iOS · Android · Desktop · Browser · App Control.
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

  /// Desktop `WorkToolPicker` grid order: devices first, then Browser & code tools.
  static let pickerOrder: [WorkUnifiedToolTab] = [
    .ios, .android, .desktop, .appControl,
    .browser, .git, .files, .proof
  ]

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

  /// Brand-aligned SF Symbol fallback (custom vector marks for iOS/Android below).
  var symbolName: String {
    switch self {
    case .git: return "arrow.triangle.branch"
    case .files: return "folder.fill"
    case .proof: return "photo.on.rectangle.angled"
    case .ios: return "apple.logo"
    case .android: return "iphone"
    case .desktop: return "display"
    case .browser: return "globe"
    case .appControl: return "macwindow"
    }
  }

  /// Desktop's signature per-tool brand tint (`workToolTileMarks.tsx`).
  var accentColor: Color {
    switch self {
    case .git: return Color(red: 0.94, green: 0.45, blue: 0.25)        // Git orange
    case .files: return Color(red: 0.46, green: 0.56, blue: 0.96)      // Files indigo
    case .proof: return Color(red: 0.20, green: 0.78, blue: 0.58)      // Proof emerald
    case .ios: return Color(red: 0.34, green: 0.65, blue: 1.0)         // Apple blue
    case .android: return Color(red: 0.24, green: 0.86, blue: 0.52)    // Android green (#3DDC84)
    case .desktop: return Color(red: 0.38, green: 0.74, blue: 0.98)    // Desktop sky
    case .browser: return Color(red: 0.24, green: 0.72, blue: 0.96)    // Browser cyan
    case .appControl: return Color(red: 0.96, green: 0.42, blue: 0.56) // App Control rose
    }
  }

  /// Matching `WorkDeviceKind` for tabs that support Desktop-parity Source Switching.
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

/// Sheet presentation payload for `WorkUnifiedToolsDrawer`: `initialTab == nil`
/// lands on Desktop's vibrant 2-column Bento Tool Grid (`WorkToolPicker`);
/// non-nil jumps straight into that tool tab.
struct WorkUnifiedToolsDrawerRequest: Identifiable, Equatable {
  let id = UUID()
  let initialTab: WorkUnifiedToolTab?
}

// MARK: - Brand Mark Views (Matches Desktop's WorkToolTileMarks)

struct WorkToolBrandMarkView: View {
  let tab: WorkUnifiedToolTab
  var size: CGFloat = 14
  var colored: Bool = true

  var body: some View {
    Group {
      switch tab {
      case .android:
        AndroidHeadBrandShape()
          .fill(colored ? tab.accentColor : ADEColor.textSecondary)
          .frame(width: size * 1.15, height: size * 0.85)
      default:
        Image(systemName: tab.symbolName)
          .font(.system(size: size, weight: .semibold))
          .foregroundStyle(colored ? tab.accentColor : ADEColor.textSecondary)
      }
    }
    .frame(width: size + 2, height: size + 2)
  }
}

/// Minimal Android robot-head silhouette matching Desktop's `AndroidMark`.
struct AndroidHeadBrandShape: Shape {
  func path(in rect: CGRect) -> Path {
    var p = Path()
    let w = rect.width
    let h = rect.height
    let domeRect = CGRect(x: w * 0.12, y: h * 0.28, width: w * 0.76, height: h * 1.2)
    p.addArc(
      center: CGPoint(x: domeRect.midX, y: h * 0.92),
      radius: domeRect.width * 0.5,
      startAngle: .degrees(180),
      endAngle: .degrees(0),
      clockwise: false
    )
    p.closeSubpath()
    // Left antenna
    p.move(to: CGPoint(x: w * 0.30, y: h * 0.38))
    p.addLine(to: CGPoint(x: w * 0.21, y: h * 0.12))
    p.addLine(to: CGPoint(x: w * 0.26, y: h * 0.10))
    p.addLine(to: CGPoint(x: w * 0.35, y: h * 0.36))
    p.closeSubpath()
    // Right antenna
    p.move(to: CGPoint(x: w * 0.70, y: h * 0.38))
    p.addLine(to: CGPoint(x: w * 0.79, y: h * 0.12))
    p.addLine(to: CGPoint(x: w * 0.74, y: h * 0.10))
    p.addLine(to: CGPoint(x: w * 0.65, y: h * 0.36))
    p.closeSubpath()
    return p
  }
}

// MARK: - Atmospheric DAEX Violet-Indigo Mesh Backdrop (Desktop WorkToolPickerBackdrop)

struct WorkToolsPickerBackdropView: View {
  @Environment(\.colorScheme) private var colorScheme

  var body: some View {
    if #available(iOS 18.0, *) {
      MeshGradient(
        width: 3,
        height: 3,
        points: [
          SIMD2(0.0, 0.0), SIMD2(0.5, 0.0), SIMD2(1.0, 0.0),
          SIMD2(0.0, 0.48), SIMD2(0.54, 0.44), SIMD2(1.0, 0.52),
          SIMD2(0.0, 1.0), SIMD2(0.46, 1.0), SIMD2(1.0, 1.0),
        ],
        colors: meshColors
      )
      .ignoresSafeArea()
    } else {
      LinearGradient(
        colors: colorScheme == .dark
          ? [Color(red: 0.08, green: 0.06, blue: 0.14), Color(red: 0.16, green: 0.10, blue: 0.30)]
          : [Color(red: 0.98, green: 0.97, blue: 0.96), Color(red: 0.91, green: 0.89, blue: 0.99)],
        startPoint: .topLeading,
        endPoint: .bottomTrailing
      )
      .ignoresSafeArea()
    }
  }

  private var meshColors: [Color] {
    if colorScheme == .dark {
      return [
        Color(red: 0.07, green: 0.06, blue: 0.11), Color(red: 0.16, green: 0.10, blue: 0.30), Color(red: 0.09, green: 0.08, blue: 0.18),
        Color(red: 0.12, green: 0.09, blue: 0.24), Color(red: 0.24, green: 0.14, blue: 0.46), Color(red: 0.11, green: 0.13, blue: 0.28),
        Color(red: 0.06, green: 0.06, blue: 0.09), Color(red: 0.13, green: 0.09, blue: 0.22), Color(red: 0.07, green: 0.07, blue: 0.12),
      ]
    } else {
      // Mirrors Desktop's light theme palette (#faf8f5 -> #EDE9FE -> #C4B5FD -> #A5B4FC).
      return [
        Color(red: 0.98, green: 0.97, blue: 0.96), Color(red: 0.93, green: 0.91, blue: 0.99), Color(red: 0.96, green: 0.95, blue: 0.99),
        Color(red: 0.94, green: 0.92, blue: 0.99), Color(red: 0.86, green: 0.82, blue: 0.99), Color(red: 0.85, green: 0.88, blue: 0.99),
        Color(red: 0.97, green: 0.96, blue: 0.97), Color(red: 0.92, green: 0.90, blue: 0.99), Color(red: 0.96, green: 0.96, blue: 0.98),
      ]
    }
  }
}

// MARK: - Shared Horizontal Tab Strip (Used by Drawer & DuoToolsPane)

struct WorkToolsTabStrip: View {
  @Binding var selectedTab: WorkUnifiedToolTab
  var activeTabs: Set<WorkUnifiedToolTab> = []
  var proofCount: Int = 0
  var onShowGrid: (() -> Void)? = nil
  var onSelect: ((WorkUnifiedToolTab) -> Void)? = nil

  var body: some View {
    HStack(spacing: 6) {
      if let onShowGrid {
        Button {
          ADEHaptics.light()
          onShowGrid()
        } label: {
          Image(systemName: "square.grid.2x2")
            .font(.system(size: 13.5, weight: .semibold))
            .foregroundStyle(ADEColor.textPrimary)
            .frame(width: 30, height: 30)
            .background(ADEColor.surfaceBackground.opacity(0.85), in: RoundedRectangle(cornerRadius: 8, style: .continuous))
            .overlay(
              RoundedRectangle(cornerRadius: 8, style: .continuous)
                .strokeBorder(ADEColor.border.opacity(0.5), lineWidth: 1)
            )
        }
        .buttonStyle(.plain)
        .accessibilityLabel("All tools grid")
        .accessibilityIdentifier("WorkToolsDrawer.BackToGrid")
        .padding(.leading, 12)
      }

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
                  WorkToolBrandMarkView(tab: tab, size: 12.5, colored: isSelected || isLive)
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
                .padding(.horizontal, 9)
                .padding(.vertical, 6)
                .background(
                  isSelected ? tab.accentColor.opacity(0.18) : ADEColor.surfaceBackground.opacity(0.68),
                  in: Capsule(style: .continuous)
                )
                .overlay(
                  Capsule(style: .continuous)
                    .strokeBorder(
                      isSelected ? tab.accentColor.opacity(0.6) : ADEColor.border.opacity(0.4),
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
          .padding(.leading, onShowGrid == nil ? 12 : 2)
          .padding(.trailing, 14)
          .padding(.vertical, 7)
        }
        .clipped()
        .onChange(of: selectedTab) { _, tab in
          withAnimation(.easeOut(duration: 0.2)) {
            proxy.scrollTo(tab, anchor: .center)
          }
        }
      }
    }
    .background(ADEColor.pageBackground.opacity(0.92))
    .overlay(alignment: .bottom) {
      Divider().opacity(0.45)
    }
  }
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
      onOpenLiveStage(.simulator(nil), targetLane)
    case .android(let targetLane, _):
      onOpenLiveStage(.android(nil), targetLane)
    case .macDesktop(let targetLane, _, _):
      onOpenLiveStage(.macDesktop(nil), targetLane)
    case .appControl(let targetLane):
      onOpenLiveStage(.appControl(nil), targetLane)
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

// MARK: - Desktop-Parity 2-Column Bento Tool Grid (`WorkToolPicker.tsx`)

private struct WorkToolsPickerGridView: View {
  let laneId: String
  let sessionId: String
  let lanes: [LaneSummary]
  let proofCount: Int
  let snapshot: WorkNowLivePillSnapshot
  let machineName: String
  let onPickTab: (WorkUnifiedToolTab) -> Void
  let onLaunchLiveStream: (WorkNowLiveStreamItem) -> Void

  @Environment(\.colorScheme) private var colorScheme
  @Environment(\.accessibilityReduceMotion) private var reduceMotion

  private let columns = [
    GridItem(.flexible(), spacing: 10),
    GridItem(.flexible(), spacing: 10),
  ]

  private var laneBranch: String? {
    lanes.first(where: { $0.id == laneId })?.branchRef
  }

  var body: some View {
    ScrollView(showsIndicators: false) {
      VStack(alignment: .leading, spacing: 12) {
        if !snapshot.streams.isEmpty {
          liveSpotlightBanner
        }

        LazyVGrid(columns: columns, spacing: 10) {
          ForEach(WorkUnifiedToolTab.pickerOrder) { tab in
            let stream = snapshot.streams.first(where: { $0.unifiedTab == tab })
            let isLive = stream != nil || snapshot.activeToolTabs.contains(tab)
            WorkToolBentoTile(
              tab: tab,
              isLive: isLive,
              isAgentActive: stream?.isAgentActive == true,
              statusLine: statusLine(for: tab, stream: stream, isLive: isLive),
              detailLine: detailLine(for: tab, stream: stream),
              badgeText: tab == .proof && proofCount > 0 ? "\(proofCount)" : nil,
              onTap: {
                ADEHaptics.light()
                onPickTab(tab)
              }
            )
          }
        }
      }
      .padding(.horizontal, 14)
      .padding(.top, 10)
      .padding(.bottom, 24)
    }
  }

  /// Quick live-stream spotlight bar at the top of the Bento grid so active
  /// devices (local Simulator or DAEX Cloud iPhone) are 1-tap to LiveStage.
  @ViewBuilder
  private var liveSpotlightBanner: some View {
    if let primary = snapshot.primary {
      let accent = primary.unifiedTab.accentColor
      Button {
        ADEHaptics.light()
        onLaunchLiveStream(primary)
      } label: {
        HStack(spacing: 10) {
          ZStack {
            RoundedRectangle(cornerRadius: 10, style: .continuous)
              .fill(accent.opacity(0.22))
              .frame(width: 34, height: 34)
            WorkToolBrandMarkView(tab: primary.unifiedTab, size: 16, colored: true)
          }
          VStack(alignment: .leading, spacing: 2) {
            HStack(spacing: 6) {
              Circle()
                .fill(primary.isAgentActive ? ADEColor.accent : ADEColor.success)
                .frame(width: 7, height: 7)
              Text(primary.title)
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(ADEColor.textPrimary)
                .lineLimit(1)
            }
            Text("\(primary.statusText) · Tap to open full-screen LiveStage")
              .font(.caption)
              .foregroundStyle(ADEColor.textSecondary)
              .lineLimit(1)
          }
          Spacer(minLength: 4)
          Image(systemName: "arrow.up.left.and.arrow.down.right")
            .font(.caption.weight(.bold))
            .foregroundStyle(accent)
            .padding(8)
            .background(accent.opacity(0.14), in: Circle())
        }
        .padding(11)
        .background(
          (colorScheme == .dark ? Color.white.opacity(0.08) : Color.white.opacity(0.78)),
          in: RoundedRectangle(cornerRadius: 16, style: .continuous)
        )
        .overlay(
          RoundedRectangle(cornerRadius: 16, style: .continuous)
            .strokeBorder(accent.opacity(0.55), lineWidth: 1.25)
        )
        .shadow(color: accent.opacity(colorScheme == .dark ? 0.25 : 0.14), radius: 10, y: 4)
      }
      .buttonStyle(.plain)
      .accessibilityIdentifier("WorkToolsDrawer.LiveSpotlight")
    }
  }

  private func statusLine(for tab: WorkUnifiedToolTab, stream: WorkNowLiveStreamItem?, isLive: Bool) -> String {
    if let stream {
      return "\(stream.title) · \(stream.statusText)"
    }
    switch tab {
    case .ios:
      return "Simulator & \(Brand.cloudName) iPhone"
    case .android:
      return "Android emulator"
    case .desktop:
      return "Lane screen"
    case .appControl:
      return isLive ? "App running · live" : "Desktop & Electron apps"
    case .browser:
      return isLive ? "Active browser tabs" : "Shared browser"
    case .git:
      return laneBranch.map { "Branch \($0)" } ?? "Diffs & commits"
    case .files:
      return "Browse worktree files"
    case .proof:
      return proofCount > 0
        ? "\(proofCount) artifact\(proofCount == 1 ? "" : "s") filed"
        : "Screenshots & recordings"
    }
  }

  private func detailLine(for tab: WorkUnifiedToolTab, stream: WorkNowLiveStreamItem?) -> String? {
    if let stream {
      if case .cloudIphone = stream.kind { return Brand.cloudName }
      if case .simulator(_, let remote) = stream.kind, let remote { return remote }
      return machineName
    }
    switch tab {
    case .ios, .android, .desktop, .appControl:
      return machineName
    case .browser, .git, .files, .proof:
      return nil
    }
  }
}

/// One frosted-glass Bento tile matching Desktop's `WorkToolPicker` `.ade-tool-tile`.
private struct WorkToolBentoTile: View {
  let tab: WorkUnifiedToolTab
  let isLive: Bool
  let isAgentActive: Bool
  let statusLine: String
  let detailLine: String?
  let badgeText: String?
  let onTap: () -> Void

  @Environment(\.colorScheme) private var colorScheme
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @State private var pulse = false

  private var cardFill: Color {
    if colorScheme == .dark {
      return Color.white.opacity(isLive ? 0.10 : 0.06)
    }
    return Color.white.opacity(isLive ? 0.88 : 0.74)
  }

  private var borderStroke: Color {
    if isLive {
      return tab.accentColor.opacity(colorScheme == .dark ? 0.65 : 0.55)
    }
    return colorScheme == .dark ? Color.white.opacity(0.11) : Color.black.opacity(0.06)
  }

  private var cardShadowColor: Color {
    if isLive {
      return tab.accentColor.opacity(colorScheme == .dark ? 0.22 : 0.14)
    }
    return Color.black.opacity(colorScheme == .dark ? 0.2 : 0.04)
  }

  var body: some View {
    Button(action: onTap) {
      VStack(alignment: .leading, spacing: 10) {
        HStack(alignment: .top, spacing: 8) {
          ZStack {
            RoundedRectangle(cornerRadius: 10, style: .continuous)
              .fill(tab.accentColor.opacity(colorScheme == .dark ? 0.22 : 0.14))
              .frame(width: 34, height: 34)
            WorkToolBrandMarkView(tab: tab, size: 16, colored: true)
          }
          Spacer(minLength: 4)
          if let badgeText {
            Text(badgeText)
              .font(.caption2.weight(.bold).monospacedDigit())
              .foregroundStyle(tab.accentColor)
              .padding(.horizontal, 7)
              .padding(.vertical, 3)
              .background(tab.accentColor.opacity(0.16), in: Capsule())
          } else if isLive {
            ZStack {
              if !reduceMotion {
                Circle()
                  .fill(tab.accentColor.opacity(0.38))
                  .frame(width: 14, height: 14)
                  .scaleEffect(pulse ? 1.35 : 0.8)
                  .opacity(pulse ? 0.15 : 0.75)
                  .onAppear {
                    withAnimation(.easeInOut(duration: 1.4).repeatForever(autoreverses: true)) {
                      pulse = true
                    }
                  }
              }
              Circle()
                .fill(isAgentActive ? ADEColor.accent : tab.accentColor)
                .frame(width: 7.5, height: 7.5)
            }
            .frame(width: 14, height: 14)
          }
        }

        VStack(alignment: .leading, spacing: 3) {
          Text(tab.title)
            .font(.subheadline.weight(.semibold))
            .foregroundStyle(ADEColor.textPrimary)
            .lineLimit(1)
          Text(statusLine)
            .font(.caption)
            .foregroundStyle(isLive ? tab.accentColor : ADEColor.textSecondary)
            .lineLimit(2)
            .fixedSize(horizontal: false, vertical: true)
        }

        Spacer(minLength: 0)

        if let detailLine {
          HStack(spacing: 4) {
            Image(systemName: detailLine == Brand.cloudName ? "cloud.fill" : "desktopcomputer")
              .font(.system(size: 9.5, weight: .semibold))
            Text(detailLine)
              .font(.caption2.weight(.medium))
              .lineLimit(1)
              .truncationMode(.tail)
          }
          .foregroundStyle(ADEColor.textMuted)
        }
      }
      .padding(13)
      .frame(maxWidth: .infinity, minHeight: 124, alignment: .topLeading)
      .background(cardFill, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
      .overlay(
        RoundedRectangle(cornerRadius: 16, style: .continuous)
          .strokeBorder(borderStroke, lineWidth: isLive ? 1.4 : 1)
      )
      .shadow(color: cardShadowColor, radius: isLive ? 10 : 4, y: isLive ? 4 : 2)
    }
    .buttonStyle(.plain)
    .accessibilityLabel(isLive ? "\(tab.title), \(statusLine)" : tab.title)
    .accessibilityIdentifier("WorkToolsDrawer.Tile.\(tab.rawValue)")
  }
}

// MARK: - Git Tab (Embedded Lane Diffs / Commits)

struct WorkDrawerGitTabView: View {
  let laneId: String
  let lanes: [LaneSummary]

  @ObservedObject private var syncPublishes = SyncMenuSafePublisher.shared
  private var syncService: SyncService { syncPublishes.service }

  private var snapshot: LaneListSnapshot? {
    guard let lane = lanes.first(where: { $0.id == laneId }) else { return nil }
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

// MARK: - Device Tool Tabs (Source Switcher + Live Embedded Cinema Stage)

/// Compact frosted top bar inside device tabs: Source Switcher + Expand to LiveStage.
private struct WorkDrawerDeviceHeaderBar: View {
  let kind: WorkDeviceKind
  let sessionId: String
  let laneId: String
  let agentActivity: String?
  let deviceLabel: String?
  let remoteDevices: [WorkRemoteWorkDevice]
  let accentColor: Color
  let showExpand: Bool
  let onExpand: () -> Void
  let onSwitchSource: (WorkToolMachineOption) -> Void
  let onAskAgent: (String) -> Void

  var body: some View {
    VStack(spacing: 6) {
      HStack(spacing: 8) {
        WorkDeviceSourceBar(
          kind: kind,
          sessionId: sessionId,
          laneId: laneId,
          agentActivity: agentActivity,
          deviceLabel: deviceLabel,
          remoteDevices: remoteDevices,
          accentColor: accentColor,
          onSwitchSource: onSwitchSource,
          onAskAgent: onAskAgent
        )
        if showExpand {
          Button {
            ADEHaptics.light()
            onExpand()
          } label: {
            Label("Full screen", systemImage: "arrow.up.left.and.arrow.down.right")
              .labelStyle(.iconOnly)
              .font(.caption.weight(.bold))
              .foregroundStyle(ADEColor.textPrimary)
              .frame(width: 32, height: 32)
              .background(ADEColor.surfaceBackground.opacity(0.9), in: Circle())
              .overlay(Circle().strokeBorder(ADEColor.border.opacity(0.55), lineWidth: 1))
          }
          .buttonStyle(.plain)
          .accessibilityLabel("Expand to full screen")
          .accessibilityIdentifier("WorkToolsDrawer.ExpandLiveStage")
        }
      }
    }
    .padding(.horizontal, 12)
    .padding(.vertical, 8)
  }
}

/// iOS tab inside the Unified Work Tools Drawer & Duo pane:
/// Unified Source Switcher (Local Mac Simulator · Remote Mac Simulators · DAEX Cloud iPhone)
/// + LIVE EMBEDDED DEVICE STAGE right inside the drawer + one-tap expand to full-screen `LiveStage`.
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
  @Environment(\.colorScheme) private var colorScheme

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

  private var hintSimulatorName: String? {
    guard case .simulator = liveStreamHint?.kind else { return nil }
    return liveStreamHint?.title
  }

  private var simulatorIsUp: Bool {
    appleDeviceRunningName(appleStatus) != nil || hintSimulatorName != nil
  }

  var body: some View {
    VStack(spacing: 0) {
      WorkDrawerDeviceHeaderBar(
        kind: .ios,
        sessionId: sessionId,
        laneId: laneId,
        agentActivity: appleDeviceOwnerLabel(appleStatus?.owner).map { "Using simulator (\($0))" },
        deviceLabel: isCloudSelected
          ? cloudIphoneDeviceName(cloudStatus?.phone?.device)
          : (appleDeviceRunningName(appleStatus) ?? hintSimulatorName),
        remoteDevices: remoteDevices,
        accentColor: WorkUnifiedToolTab.ios.accentColor,
        showExpand: isCloudSelected ? (cloudStatus?.isReady == true) : true,
        onExpand: {
          if isCloudSelected {
            onOpenLiveStage(.cloudIphone(cloudStatus), laneId)
          } else {
            onOpenLiveStage(.simulator(appleStatus), activeTargetLaneId)
          }
        },
        onSwitchSource: { _ in
          loading = true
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
      await refresh()
      while !Task.isCancelled {
        try? await Task.sleep(for: .seconds(isCloudSelected ? 10 : 5))
        guard !Task.isCancelled else { return }
        await refresh()
      }
    }
  }

  /// Embedded live simulator stream filling the drawer in a sleek dark cinema stage!
  @ViewBuilder
  private var simulatorStage: some View {
    if simulatorIsUp {
      embeddedSimulatorViewer
        .clipShape(RoundedRectangle(cornerRadius: 20, style: .continuous))
        .overlay(
          RoundedRectangle(cornerRadius: 20, style: .continuous)
            .strokeBorder(WorkUnifiedToolTab.ios.accentColor.opacity(0.4), lineWidth: 1.2)
        )
        .shadow(color: .black.opacity(0.28), radius: 14, y: 6)
        .padding(.horizontal, 12)
        .padding(.bottom, 12)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    } else {
      WorkDrawerEmptyDeviceStage(
        tab: .ios,
        title: loading && appleStatus == nil ? "Checking simulator…" : "Apple Simulator",
        subtitle: "No simulator is running on \(syncService.laneMachineName(laneId: activeTargetLaneId)) yet. Ask the agent to boot one, or switch Source above to \(Brand.cloudName) iPhone.",
        loading: loading && appleStatus == nil,
        primaryTitle: "Open simulator viewer",
        primarySymbol: "iphone",
        onPrimary: {
          onOpenLiveStage(.simulator(appleStatus), activeTargetLaneId)
        }
      )
    }
  }

  @ViewBuilder
  private var embeddedSimulatorViewer: some View {
    #if DEBUG
    let preview: AppleDeviceViewerPreview? = {
      if case .simulator(let p)? = WorkSessionDestinationView.fixtureStagePreview(.simulator) {
        return p
      }
      return nil
    }()
    AppleDeviceViewer(
      laneId: activeTargetLaneId,
      chatSessionId: sessionId,
      initialStatus: appleStatus,
      presentation: .pane(.beside),
      chromeInsets: EdgeInsets(),
      preview: preview
    )
    #else
    AppleDeviceViewer(
      laneId: activeTargetLaneId,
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
      .clipShape(RoundedRectangle(cornerRadius: 20, style: .continuous))
      .overlay(
        RoundedRectangle(cornerRadius: 20, style: .continuous)
          .strokeBorder(ADEColor.accent.opacity(0.45), lineWidth: 1.2)
      )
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
      do {
        let next = try await syncService.fetchCloudIphoneStatus(sessionId: sessionId)
        cloudStatus = next
        CloudIphoneLiveStore.shared.noteStatus(next)
        loading = false
      } catch {
        loading = false
      }
    } else {
      guard !activeTargetLaneId.isEmpty else { loading = false; return }
      do {
        let next = try await syncService.fetchAppleDeviceStatus(laneId: activeTargetLaneId)
        appleStatus = next
        loading = false
      } catch {
        loading = false
      }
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
  let onOpenLiveStage: (LiveStage.Seed, String) -> Void
  let onAskAgent: (String) -> Void

  @ObservedObject private var syncPublishes = SyncMenuSafePublisher.shared
  @ObservedObject private var sourcesStore = WorkChatDeviceSourcesStore.shared
  @Environment(\.scenePhase) private var scenePhase
  @State private var androidStatus: AndroidDeviceStatus?
  @State private var loading = true

  private var syncService: SyncService { syncPublishes.service }
  private var activeTargetLaneId: String {
    guard case .machine(let machineKey, _, _)? = sourcesStore.choice(for: .android, sessionId: sessionId) else { return laneId }
    if let dev = remoteDevices.first(where: { $0.machineKey.lowercased() == machineKey.lowercased() }),
       let remoteLane = syncService.registerRemoteWorkCopyLane(dev) {
      return remoteLane
    }
    return laneId
  }

  private var isUp: Bool {
    androidStatus.flatMap { androidDeviceState($0) } == "booted" || liveStreamHint != nil
  }

  var body: some View {
    VStack(spacing: 0) {
      WorkDrawerDeviceHeaderBar(
        kind: .android,
        sessionId: sessionId,
        laneId: laneId,
        agentActivity: androidDeviceOwnerLabel(androidStatus?.owner).map { "Using emulator (\($0))" },
        deviceLabel: androidStatus.map { androidDeviceDisplayName($0) } ?? liveStreamHint?.title,
        remoteDevices: remoteDevices,
        accentColor: WorkUnifiedToolTab.android.accentColor,
        showExpand: true,
        onExpand: { onOpenLiveStage(.android(androidStatus), activeTargetLaneId) },
        onSwitchSource: { _ in loading = true },
        onAskAgent: onAskAgent
      )

      if isUp {
        #if DEBUG
        let preview: AndroidDeviceViewerPreview? = {
          if case .android(let p)? = WorkSessionDestinationView.fixtureStagePreview(.android) { return p }
          return nil
        }()
        AndroidDeviceViewer(
          laneId: activeTargetLaneId,
          chatSessionId: sessionId,
          initialStatus: androidStatus,
          presentation: .pane(.beside),
          chromeInsets: EdgeInsets(),
          preview: preview
        )
        #else
        AndroidDeviceViewer(
          laneId: activeTargetLaneId,
          chatSessionId: sessionId,
          initialStatus: androidStatus,
          presentation: .pane(.beside),
          chromeInsets: EdgeInsets()
        )
        #endif
      } else {
        WorkDrawerEmptyDeviceStage(
          tab: .android,
          title: loading && androidStatus == nil ? "Checking emulator…" : "Android Emulator",
          subtitle: "No Android emulator is running on \(syncService.laneMachineName(laneId: activeTargetLaneId)) yet.",
          loading: loading && androidStatus == nil,
          primaryTitle: "Open emulator viewer",
          primarySymbol: "iphone",
          onPrimary: { onOpenLiveStage(.android(androidStatus), activeTargetLaneId) }
        )
      }
    }
    .task(id: "\(sessionId)|\(activeTargetLaneId)|\(scenePhase == .active)") {
      guard scenePhase == .active, !activeTargetLaneId.isEmpty else { return }
      while !Task.isCancelled {
        if let next = try? await syncService.fetchAndroidDeviceStatus(laneId: activeTargetLaneId) {
          androidStatus = next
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
  let onOpenLiveStage: (LiveStage.Seed, String) -> Void
  let onAskAgent: (String) -> Void

  @ObservedObject private var syncPublishes = SyncMenuSafePublisher.shared
  @ObservedObject private var sourcesStore = WorkChatDeviceSourcesStore.shared

  private var syncService: SyncService { syncPublishes.service }
  private var activeTargetLaneId: String {
    guard case .machine(let machineKey, _, _)? = sourcesStore.choice(for: .screen, sessionId: sessionId) else { return laneId }
    if let dev = remoteDevices.first(where: { $0.machineKey.lowercased() == machineKey.lowercased() }),
       let remoteLane = syncService.registerRemoteWorkCopyLane(dev) {
      return remoteLane
    }
    return laneId
  }

  var body: some View {
    VStack(spacing: 0) {
      WorkDrawerDeviceHeaderBar(
        kind: .screen,
        sessionId: sessionId,
        laneId: laneId,
        agentActivity: nil,
        deviceLabel: syncService.laneMachineName(laneId: activeTargetLaneId),
        remoteDevices: remoteDevices,
        accentColor: WorkUnifiedToolTab.desktop.accentColor,
        showExpand: true,
        onExpand: { onOpenLiveStage(.macDesktop(nil), activeTargetLaneId) },
        onSwitchSource: { _ in },
        onAskAgent: onAskAgent
      )

      if liveStreamHint != nil {
        #if DEBUG
        let preview: MacDesktopViewerPreview? = {
          if case .macDesktop(let p)? = WorkSessionDestinationView.fixtureStagePreview(.macDesktop) { return p }
          return nil
        }()
        MacDesktopViewer(
          laneId: activeTargetLaneId,
          initialState: nil,
          chatSessionId: sessionId,
          presentation: .pane(.beside),
          chromeInsets: EdgeInsets(),
          preview: preview
        )
        #else
        MacDesktopViewer(
          laneId: activeTargetLaneId,
          initialState: nil,
          chatSessionId: sessionId,
          presentation: .pane(.beside),
          chromeInsets: EdgeInsets()
        )
        #endif
      } else {
        WorkToolsSheet(laneId: activeTargetLaneId, tool: .macDesktop, embedded: true)
          .id(activeTargetLaneId)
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
  let onOpenLiveStage: (LiveStage.Seed, String) -> Void
  let onAskAgent: (String) -> Void

  @ObservedObject private var syncPublishes = SyncMenuSafePublisher.shared
  @ObservedObject private var sourcesStore = WorkChatDeviceSourcesStore.shared

  private var syncService: SyncService { syncPublishes.service }
  private var activeTargetLaneId: String {
    guard case .machine(let machineKey, _, _)? = sourcesStore.choice(for: .app, sessionId: sessionId) else { return laneId }
    if let dev = remoteDevices.first(where: { $0.machineKey.lowercased() == machineKey.lowercased() }),
       let remoteLane = syncService.registerRemoteWorkCopyLane(dev) {
      return remoteLane
    }
    return laneId
  }

  var body: some View {
    VStack(spacing: 0) {
      WorkDrawerDeviceHeaderBar(
        kind: .app,
        sessionId: sessionId,
        laneId: laneId,
        agentActivity: nil,
        deviceLabel: syncService.laneMachineName(laneId: activeTargetLaneId),
        remoteDevices: remoteDevices,
        accentColor: WorkUnifiedToolTab.appControl.accentColor,
        showExpand: true,
        onExpand: { onOpenLiveStage(.appControl(nil), activeTargetLaneId) },
        onSwitchSource: { _ in },
        onAskAgent: onAskAgent
      )
      WorkToolsSheet(laneId: activeTargetLaneId, tool: .appControl, embedded: true)
    }
  }
}

/// Atmospheric ready/empty stage over the DAEX violet mesh backdrop when a
/// device isn't booted yet — replaces generic flat white Settings cards.
private struct WorkDrawerEmptyDeviceStage: View {
  let tab: WorkUnifiedToolTab
  let title: String
  let subtitle: String
  let loading: Bool
  let primaryTitle: String
  let primarySymbol: String
  let onPrimary: () -> Void

  @Environment(\.colorScheme) private var colorScheme

  var body: some View {
    VStack(spacing: 18) {
      Spacer(minLength: 12)
      ZStack {
        Circle()
          .fill(tab.accentColor.opacity(colorScheme == .dark ? 0.22 : 0.14))
          .frame(width: 72, height: 72)
          .overlay(Circle().strokeBorder(tab.accentColor.opacity(0.45), lineWidth: 1.5))
        if loading {
          ProgressView()
            .tint(tab.accentColor)
        } else {
          WorkToolBrandMarkView(tab: tab, size: 30, colored: true)
        }
      }
      VStack(spacing: 6) {
        Text(title)
          .font(.title3.weight(.semibold))
          .foregroundStyle(ADEColor.textPrimary)
          .multilineTextAlignment(.center)
        Text(subtitle)
          .font(.subheadline)
          .foregroundStyle(ADEColor.textSecondary)
          .multilineTextAlignment(.center)
          .fixedSize(horizontal: false, vertical: true)
      }
      .padding(.horizontal, 24)

      Button {
        ADEHaptics.light()
        onPrimary()
      } label: {
        Label(primaryTitle, systemImage: primarySymbol)
          .font(.subheadline.weight(.semibold))
          .foregroundStyle(.white)
          .padding(.horizontal, 20)
          .padding(.vertical, 12)
          .background(tab.accentColor, in: Capsule(style: .continuous))
          .shadow(color: tab.accentColor.opacity(0.35), radius: 10, y: 4)
      }
      .buttonStyle(.plain)
      .padding(.top, 4)

      Spacer(minLength: 24)
    }
    .frame(maxWidth: .infinity, maxHeight: .infinity)
    .padding(16)
  }
}
