import SwiftUI

// MARK: - Unified Work Tool Tab Model (1:1 Desktop Order & Brand Marks)

/// The canonical Work Tools catalog in Desktop's order:
/// iOS · Android · Desktop · App Control · Browser · Git · Files · Proof · Pull Request · Chat Info.
enum WorkUnifiedToolTab: String, CaseIterable, Identifiable, Hashable {
  case git
  case files
  case proof
  case ios
  case android
  case desktop
  case browser
  case appControl
  case pr
  case chatInfo

  var id: String { rawValue }

  /// Desktop `WorkToolPicker` grid order: devices first, then Browser, code tools, PR & Chat Info.
  static let pickerOrder: [WorkUnifiedToolTab] = [
    .ios, .android,
    .desktop, .appControl,
    .browser, .git,
    .files, .proof,
    .pr, .chatInfo,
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
    case .pr: return "Pull Request"
    case .chatInfo: return "Chat Info"
    }
  }

  /// SF Symbol fallback for surfaces that need a symbol name.
  var symbolName: String {
    switch self {
    case .git: return "arrow.triangle.branch"
    case .files: return "folder.fill"
    case .proof: return "photo.on.rectangle.angled"
    case .ios: return "apple.logo"
    case .android: return "smartphone"
    case .desktop: return "display"
    case .browser: return "globe"
    case .appControl: return "macwindow"
    case .pr: return "arrow.triangle.pull"
    case .chatInfo: return "flowchart"
    }
  }

  /// Desktop's signature per-tool brand halo & status accent (`workToolCatalog.ts`).
  var accentColor: Color {
    switch self {
    case .ios: return Color(red: 0.376, green: 0.647, blue: 0.980)       // #60A5FA Apple sky
    case .android: return Color(red: 0.239, green: 0.863, blue: 0.518)   // #3DDC84 Android green
    case .desktop: return Color(red: 0.957, green: 0.447, blue: 0.714)   // #F472B6 macOS rose (platform-aware below)
    case .appControl: return Color(red: 0.655, green: 0.545, blue: 0.980)// #A78BFA App Control violet
    case .browser: return Color(red: 0.133, green: 0.827, blue: 0.933)   // #22D3EE Browser cyan
    case .git: return Color(red: 0.941, green: 0.314, blue: 0.196)       // #F05032 Git orange-red
    case .files: return Color(red: 0.984, green: 0.749, blue: 0.141)     // #FBBF24 Files amber
    case .proof: return Color(red: 0.204, green: 0.827, blue: 0.600)     // #34D399 Proof emerald
    case .pr: return Color(red: 0.247, green: 0.725, blue: 0.314)        // #3FB950 GitHub green
    case .chatInfo: return ADEColor.accent
    }
  }

  /// Platform-aware accent color (Windows/Linux desktops use sky blue, macOS uses rose).
  func haloColor(platformLabel: String? = nil) -> Color {
    if self == .desktop, let p = platformLabel?.lowercased(), p.contains("win") || p.contains("linux") {
      return Color(red: 0.220, green: 0.741, blue: 0.973) // #38BDF8
    }
    return accentColor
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
    case .pr: return .pr
    case .chatInfo: return .chatInfo
    }
  }

  init(duoToolTab: DuoToolTab) {
    switch duoToolTab {
    case .git: self = .git
    case .files: self = .files
    case .proof: self = .proof
    case .simulator, .cloudIphone: self = .ios
    case .android: self = .android
    case .macDesktop: self = .desktop
    case .browser: self = .browser
    case .appControl: self = .appControl
    case .pr, .createPr: self = .pr
    case .chatInfo: self = .chatInfo
    }
  }
}

/// Sheet presentation payload for `WorkUnifiedToolsDrawer`: `initialTab == nil`
/// lands on Desktop's full-pane Bento Card Grid; non-nil jumps straight into
/// that tool with Back-to-Tools-Grid in the navigation bar.
struct WorkUnifiedToolsDrawerRequest: Identifiable, Equatable {
  let id = UUID()
  let initialTab: WorkUnifiedToolTab?
}

// MARK: - Brand Mark Views (Matches Desktop's WorkToolTileMarks)

struct WorkToolBrandMarkView: View {
  let tab: WorkUnifiedToolTab
  var size: CGFloat = 22
  var colored: Bool = true
  var platformLabel: String? = nil

  var body: some View {
    let halo = tab.haloColor(platformLabel: platformLabel)
    Group {
      switch tab {
      case .ios:
        Image(systemName: "apple.logo")
          .font(.system(size: size, weight: .semibold))
          .foregroundStyle(colored ? ADEColor.textPrimary : ADEColor.textSecondary)
      case .android:
        Image("AndroidLogo")
          .renderingMode(.template)
          .resizable()
          .scaledToFit()
          .foregroundStyle(colored ? halo : ADEColor.textSecondary)
          .frame(width: size * 1.15, height: size * 0.95)
      case .desktop:
        desktopMark(halo: halo)
      case .git:
        GitBrandMarkView(color: colored ? halo : ADEColor.textSecondary, size: size)
      case .appControl:
        Image(systemName: "macwindow.on.rectangle")
          .font(.system(size: size * 0.90, weight: .semibold))
          .symbolRenderingMode(.hierarchical)
          .foregroundStyle(colored ? appControlMarkColor(halo: halo) : ADEColor.textSecondary)
      case .pr:
        Image("ProviderGitHub")
          .renderingMode(.template)
          .resizable()
          .scaledToFit()
          .foregroundStyle(colored ? ADEColor.textPrimary : ADEColor.textSecondary)
          .frame(width: size, height: size)
      default:
        Image(systemName: tab.symbolName)
          .font(.system(size: size * 0.92, weight: .semibold))
          .symbolRenderingMode(.hierarchical)
          .foregroundStyle(colored ? halo : ADEColor.textSecondary)
      }
    }
    .frame(width: size + 4, height: size + 4)
  }

  @Environment(\.colorScheme) private var colorScheme

  private func appControlMarkColor(halo: Color) -> Color {
    colorScheme == .dark ? halo : Color(red: 0.376, green: 0.298, blue: 0.910) // Saturated indigo in Light mode
  }

  @ViewBuilder
  private func desktopMark(halo: Color) -> some View {
    let lower = platformLabel?.lowercased() ?? ""
    if lower.contains("win") {
      Image("WindowsLogo")
        .renderingMode(.template)
        .resizable()
        .scaledToFit()
        .foregroundStyle(colored ? halo : ADEColor.textSecondary)
        .frame(width: size * 0.92, height: size * 0.92)
    } else if lower.contains("linux") {
      Image("LinuxLogo")
        .renderingMode(.template)
        .resizable()
        .scaledToFit()
        .foregroundStyle(colored ? ADEColor.textPrimary : ADEColor.textSecondary)
        .frame(width: size, height: size)
    } else {
      Image(systemName: "desktopcomputer")
        .font(.system(size: size * 0.92, weight: .semibold))
        .symbolRenderingMode(.hierarchical)
        .foregroundStyle(colored ? halo : ADEColor.textSecondary)
    }
  }
}

/// Crisp Git diamond mark with white internal trunk, angled branch, and 3 commit
/// nodes matching the official Git logo used on Desktop's WorkToolPicker.
struct GitBrandMarkView: View {
  let color: Color
  let size: CGFloat

  var body: some View {
    ZStack {
      GitDiamondBrandShape()
        .fill(color)
      GitBranchInnerMark()
        .fill(Color.white)
    }
    .frame(width: size, height: size)
  }
}

struct GitDiamondBrandShape: Shape {
  func path(in rect: CGRect) -> Path {
    let side = min(rect.width, rect.height)
    let cx = rect.midX
    let cy = rect.midY
    let half = side * 0.48
    let corner = side * 0.12

    var diamond = Path()
    let top = CGPoint(x: cx, y: cy - half)
    let right = CGPoint(x: cx + half, y: cy)
    let bottom = CGPoint(x: cx, y: cy + half)
    let left = CGPoint(x: cx - half, y: cy)
    diamond.move(to: CGPoint(x: (top.x + right.x) / 2, y: (top.y + right.y) / 2))
    diamond.addArc(tangent1End: right, tangent2End: bottom, radius: corner)
    diamond.addArc(tangent1End: bottom, tangent2End: left, radius: corner)
    diamond.addArc(tangent1End: left, tangent2End: top, radius: corner)
    diamond.addArc(tangent1End: top, tangent2End: right, radius: corner)
    diamond.closeSubpath()
    return diamond
  }
}

private struct GitBranchInnerMark: Shape {
  func path(in rect: CGRect) -> Path {
    let s = min(rect.width, rect.height)
    let ox = rect.midX - s * 0.5
    let oy = rect.midY - s * 0.5
    func pt(_ x: CGFloat, _ y: CGFloat) -> CGPoint {
      CGPoint(x: ox + x * s, y: oy + y * s)
    }
    let lineWidth = max(1.4, s * 0.085)
    let nodeR = max(1.7, s * 0.095)

    // Trunk from upper-left diamond edge through top node down to bottom node,
    // plus angled branch from top node to right node.
    var lines = Path()
    lines.move(to: pt(0.36, 0.24))
    lines.addLine(to: pt(0.50, 0.38))
    lines.addLine(to: pt(0.50, 0.72))
    lines.move(to: pt(0.50, 0.38))
    lines.addLine(to: pt(0.67, 0.55))

    var combined = lines.strokedPath(StrokeStyle(lineWidth: lineWidth, lineCap: .round, lineJoin: .round))
    for center in [pt(0.50, 0.38), pt(0.50, 0.72), pt(0.67, 0.55)] {
      combined.addEllipse(in: CGRect(x: center.x - nodeR, y: center.y - nodeR, width: nodeR * 2, height: nodeR * 2))
    }
    return combined
  }
}

// MARK: - Git Tab & Device Header Bar

struct WorkDrawerGitTabView: View {
  let laneId: String
  let lanes: [LaneSummary]

  private var machineName: String {
    SyncService.shared?.laneMachineName(laneId: laneId) ?? ""
  }

  private var snapshots: (current: LaneListSnapshot?, all: [LaneListSnapshot]) {
    let all = lanes.map {
      LaneListSnapshot(
        lane: $0,
        runtime: LaneRuntimeSummary(bucket: "idle", runningCount: 0, awaitingInputCount: 0, endedCount: 0, sessionCount: 0),
        conflictStatus: nil,
        stateSnapshot: nil
      )
    }
    return (all.first(where: { $0.lane.id == laneId }) ?? otherCheckoutSnapshot, all)
  }

  /// A lane of another checkout that `lanes` does not list: a chat opened from
  /// the Hub shows with the open project's lanes.
  private var otherCheckoutSnapshot: LaneListSnapshot? {
    guard let lane = workParseRemoteLaneId(laneId), let repo = SyncService.shared?.remoteLaneRepo(laneId: laneId),
          var snapshot = laneRemoteRosterSnapshots(repo)
            .first(where: { workParseRemoteLaneId($0.lane.id)?.laneId == lane.laneId }) else { return nil }
    snapshot.lane.id = laneId
    return snapshot
  }

  var body: some View {
    let resolved = snapshots
    if let snapshot = resolved.current {
      LaneDetailScreen(
        laneId: laneId,
        initialSnapshot: snapshot,
        allLaneSnapshots: resolved.all,
        showsBackButton: false,
        embedded: true,
        machineName: machineName.isEmpty ? nil : machineName,
        onRefreshRoot: {}
      )
    } else {
      WorkToolStateView(
        tab: .git,
        title: "No Git lane",
        subtitle: "This chat has no Git worktree lane attached."
      )
    }
  }
}

/// Compact frosted top bar inside embedded device tabs: Source Switcher + Expand to LiveStage.
struct WorkDrawerDeviceHeaderBar: View {
  let kind: WorkDeviceKind
  let sessionId: String
  let laneId: String
  let agentActivity: String?
  let deviceLabel: String?
  let remoteDevices: [WorkRemoteWorkDevice]
  var resolvedTarget: WorkDrawerTargetResolution? = nil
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
          // Full screen opens the live device: without one there is none to take over.
          deviceLive: showExpand,
          deviceLabel: deviceLabel,
          remoteDevices: remoteDevices,
          resolvedTarget: resolvedTarget,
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
              .frame(width: 34, height: 34)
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

// MARK: - Static Atmospheric DAEX Violet-Indigo Backdrop (GPU-Cached)

/// Calm, static atmospheric backdrop matching Desktop's `WorkToolPickerBackdrop`:
/// quiet central surface with subtle opposing indigo/violet corner radiance.
/// Wrapped in `.drawingGroup()` so it rasterizes once per size/theme with zero
/// per-frame redraws during scrolling or card status updates.
struct WorkToolsPickerBackdropView: View {
  @Environment(\.colorScheme) private var colorScheme

  var body: some View {
    StaticBackdropSurface(isDark: colorScheme == .dark)
      .equatable()
      .ignoresSafeArea()
  }

  private struct StaticBackdropSurface: View, Equatable {
    let isDark: Bool

    var body: some View {
      Group {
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
        } else {
          LinearGradient(
            colors: isDark
              ? [Color(red: 0.08, green: 0.06, blue: 0.14), Color(red: 0.16, green: 0.10, blue: 0.30)]
              : [Color(red: 0.98, green: 0.97, blue: 0.96), Color(red: 0.91, green: 0.89, blue: 0.99)],
            startPoint: .topLeading,
            endPoint: .bottomTrailing
          )
        }
      }
      .drawingGroup()
    }

    private var meshColors: [Color] {
      if isDark {
        // Rich atmospheric DAEX violet-indigo center bloom & opposing depth
        // matching Desktop's WorkToolPickerBackdrop, GPU-cached via .drawingGroup().
        return [
          Color(red: 0.07, green: 0.06, blue: 0.12), Color(red: 0.16, green: 0.10, blue: 0.30), Color(red: 0.09, green: 0.08, blue: 0.18),
          Color(red: 0.12, green: 0.09, blue: 0.24), Color(red: 0.24, green: 0.14, blue: 0.46), Color(red: 0.11, green: 0.13, blue: 0.28),
          Color(red: 0.06, green: 0.06, blue: 0.09), Color(red: 0.13, green: 0.09, blue: 0.23), Color(red: 0.07, green: 0.07, blue: 0.13),
        ]
      } else {
        // Luminous warm-lavender & periwinkle atmospheric mesh (#faf8f5 -> #EDE9FE -> #C4B5FD -> #A5B4FC).
        return [
          Color(red: 0.98, green: 0.97, blue: 0.96), Color(red: 0.93, green: 0.91, blue: 0.99), Color(red: 0.96, green: 0.95, blue: 0.99),
          Color(red: 0.94, green: 0.92, blue: 0.99), Color(red: 0.86, green: 0.82, blue: 0.99), Color(red: 0.85, green: 0.88, blue: 0.99),
          Color(red: 0.97, green: 0.96, blue: 0.97), Color(red: 0.92, green: 0.90, blue: 0.99), Color(red: 0.96, green: 0.96, blue: 0.98),
        ]
      }
    }
  }
}

// MARK: - Desktop-Parity Full-Pane Bento Tool Grid (`WorkToolPicker.tsx`)

/// Optional contextual metadata handed to the Bento Grid so Git, PR, and Chat Info
/// cards show rich, accurate status lines without observing noisy stores.
struct WorkToolsGridContext: Equatable {
  var proofCount: Int = 0
  var chatInfoCount: Int = 0
  var prLabel: String? = nil
  var prState: String? = nil
  var canShowPr: Bool = false
  var canShowChatInfo: Bool = true
  var canUseLaneTools: Bool = true
}

struct WorkToolsPickerGridView: View {
  let laneId: String
  let sessionId: String
  let lanes: [LaneSummary]
  let snapshot: WorkNowLivePillSnapshot
  let machineName: String
  var context: WorkToolsGridContext = WorkToolsGridContext()
  var remoteDevices: [WorkRemoteWorkDevice] = []
  let onPickTab: (WorkUnifiedToolTab) -> Void

  @Environment(\.dynamicTypeSize) private var dynamicTypeSize

  private var visibleTabs: [WorkUnifiedToolTab] {
    WorkUnifiedToolTab.pickerOrder.filter { tab in
      switch tab {
      case .pr:
        return context.canShowPr
      case .chatInfo:
        return context.canShowChatInfo
      case .git, .files, .proof, .ios, .android, .desktop, .browser, .appControl:
        return context.canUseLaneTools
      }
    }
  }

  private var laneBranch: String? {
    lanes.first(where: { $0.id == laneId })?.branchRef
  }

  var body: some View {
    GeometryReader { proxy in
      let allTabs = visibleTabs
      let hasStandaloneChatInfo = allTabs.contains(.chatInfo) && allTabs.count > 1
      let gridTabs = hasStandaloneChatInfo ? allTabs.filter { $0 != .chatInfo } : allTabs
      let size = proxy.size
      let isPhoneTight = size.width < 520 && size.height < 760
      let outerPad: CGFloat = isPhoneTight ? 8 : (size.width > 560 ? 16 : 12)
      let gap: CGFloat = isPhoneTight ? 6 : (size.width > 560 ? 12 : 8)
      let cols = columnCount(for: size, itemCount: gridTabs.count)
      let rows = max(1, Int(ceil(Double(gridTabs.count) / Double(cols))))
      let chatInfoHeight: CGFloat = hasStandaloneChatInfo ? (isPhoneTight ? 56 : 68) : 0
      let headerHeight: CGFloat = sharedMachineBadge != nil ? (isPhoneTight ? 20 : 26) : 0
      let topPad: CGFloat = isPhoneTight ? 4 : max(6, outerPad - 6)
      let reservedVertical = topPad + outerPad
        + CGFloat(rows - 1) * gap
        + (hasStandaloneChatInfo ? chatInfoHeight + gap : 0)
        + (headerHeight > 0 ? headerHeight + gap : 0)
      let usableHeight = max(0, size.height - reservedVertical)
      // Cap Bento card height to crisp architectural proportions (132–148 pt max)
      // so wide displays never stretch cards into giant empty rectangles, while
      // letting compact phones fit all cards on screen with zero scrolling.
      let maxCardHeight: CGFloat = size.width > 560 ? 148 : 132
      let fittedRowHeight = min(maxCardHeight, usableHeight / CGFloat(rows))
      let minReadableHeight: CGFloat = dynamicTypeSize.isAccessibilitySize ? 116 : (isPhoneTight ? 76 : 86)
      let fitsWithoutScroll = !dynamicTypeSize.isAccessibilitySize && (usableHeight / CGFloat(rows)) >= minReadableHeight

      if fitsWithoutScroll {
        VStack(alignment: .leading, spacing: gap) {
          if let hostBadge = sharedMachineBadge {
            sharedHostRow(hostBadge)
          }
          gridRows(
            tabs: gridTabs,
            columns: cols,
            gap: gap,
            rowHeight: fittedRowHeight
          )
          if hasStandaloneChatInfo {
            chatInfoBannerRow
              .frame(height: chatInfoHeight)
          }
        }
        .padding(.horizontal, outerPad)
        .padding(.top, topPad)
        .padding(.bottom, outerPad)
        .frame(width: size.width, height: size.height, alignment: .topLeading)
      } else {
        ScrollView(showsIndicators: false) {
          VStack(alignment: .leading, spacing: gap) {
            if let hostBadge = sharedMachineBadge {
              sharedHostRow(hostBadge)
            }
            gridRows(
              tabs: gridTabs,
              columns: cols,
              gap: gap,
              rowHeight: max(minReadableHeight, 108)
            )
            if hasStandaloneChatInfo {
              chatInfoBannerRow
                .frame(height: chatInfoHeight)
            }
          }
          .padding(.horizontal, outerPad)
          .padding(.top, topPad)
          .padding(.bottom, 16)
        }
      }
    }
    .accessibilityIdentifier("WorkToolsGrid")
  }

  /// Displays the chat's workspace owner once above the grid instead of repeating
  /// `"your computer"` in the footer of every card. Per-card footers only appear
  /// when a tool targets a *different* machine (e.g. Mac Studio on a Windows chat)
  /// or DAEX Cloud, or for semantic badges like PR state.
  private var sharedMachineBadge: String? {
    let trimmed = machineName.trimmingCharacters(in: .whitespacesAndNewlines)
    return trimmed.isEmpty ? nil : trimmed
  }

  private func sharedHostRow(_ host: String) -> some View {
    HStack(spacing: 6) {
      Image(systemName: "desktopcomputer")
        .font(.system(size: 11, weight: .semibold))
      Text("Host · \(host)")
        .font(.caption.weight(.medium))
        .lineLimit(1)
      Spacer(minLength: 0)
    }
    .foregroundStyle(ADEColor.textMuted)
    .padding(.horizontal, 2)
  }

  private var chatInfoBannerRow: some View {
    WorkChatInfoBentoRow(
      subtitle: statusLine(for: .chatInfo, stream: nil, isLive: false),
      badgeText: badgeText(for: .chatInfo),
      onTap: {
        ADEHaptics.light()
        onPickTab(.chatInfo)
      }
    )
  }

  private func columnCount(for size: CGSize, itemCount: Int) -> Int {
    let safeCount = max(1, itemCount)
    if dynamicTypeSize.isAccessibilitySize { return 1 }
    let width = size.width
    let height = size.height
    // Wide shallow spaces (e.g. Duo tabletop upper half or landscape sheet): use 3–5 columns so all cards fit cleanly!
    if width >= 540, width > height * 1.45 {
      let maxByWidth = max(2, Int((width - 24) / 148))
      return min(safeCount, min(5, maxByWidth))
    }
    if width >= 620 {
      return min(safeCount, 3)
    }
    return min(safeCount, 2)
  }

  private func gridRows(
    tabs: [WorkUnifiedToolTab],
    columns: Int,
    gap: CGFloat,
    rowHeight: CGFloat
  ) -> some View {
    let chunked = stride(from: 0, to: tabs.count, by: columns).map { start in
      Array(tabs[start..<min(start + columns, tabs.count)])
    }
    let compactDensity = rowHeight < 102
    return VStack(spacing: gap) {
      ForEach(Array(chunked.enumerated()), id: \.offset) { _, rowTabs in
        HStack(spacing: gap) {
          ForEach(rowTabs) { tab in
            let stream = resolvedStream(for: tab)
            let isLive = stream != nil || (tab == .browser && snapshot.activeToolTabs.contains(.browser))
            let platformLabel: String? = {
              if case .macDesktop(_, _, let p) = stream?.kind { return p }
              return nil
            }()
            WorkToolBentoTile(
              tab: tab,
              isLive: isLive,
              isAgentActive: stream?.isAgentActive == true,
              statusLine: statusLine(for: tab, stream: stream, isLive: isLive),
              footerBadge: footerBadge(for: tab, stream: stream),
              badgeText: badgeText(for: tab),
              platformLabel: platformLabel,
              compact: compactDensity,
              onTap: {
                ADEHaptics.light()
                onPickTab(tab)
              }
            )
            .frame(maxWidth: .infinity, minHeight: rowHeight, maxHeight: rowHeight)
          }
        }
      }
    }
  }

  private func badgeText(for tab: WorkUnifiedToolTab) -> String? {
    switch tab {
    case .proof:
      return context.proofCount > 0 ? "\(context.proofCount)" : nil
    case .chatInfo:
      return context.chatInfoCount > 0 ? "\(context.chatInfoCount)" : nil
    default:
      return nil
    }
  }

  /// Selects the live stream matching `workDrawerResolveTarget` rules (e.g.
  /// ignores an unrelated chat's Cloud iPhone on a Mac chat unless Cloud is
  /// explicitly selected for this session).
  private func resolvedStream(for tab: WorkUnifiedToolTab) -> WorkNowLiveStreamItem? {
    let candidates = snapshot.streams.filter { $0.unifiedTab == tab }
    guard tab == .ios else { return candidates.first }
    let chosenCloud = WorkChatDeviceSourcesStore.shared.choice(for: .ios, sessionId: sessionId)?.isCloud == true
    let chatCanRunIos = localChatSupports(.ios)
    let cloudChatId = CloudIphoneLiveStore.shared.badge?.chatSessionId
    if chosenCloud {
      return candidates.first(where: { if case .cloudIphone = $0.kind { return true }; return false })
    }
    return candidates.first { item in
      if case .cloudIphone = item.kind {
        return cloudChatId == sessionId || !chatCanRunIos
      }
      return true
    }
  }

  private func localChatSupports(_ kind: WorkDeviceKind) -> Bool {
    guard let syncService = SyncService.shared else { return true }
    let options = syncService.workToolMachineOptions(
      for: kind,
      sessionId: sessionId,
      laneId: laneId,
      remoteDevices: remoteDevices,
      chosen: nil
    )
    return options.contains(where: \.isChat)
  }

  private func statusLine(for tab: WorkUnifiedToolTab, stream: WorkNowLiveStreamItem?, isLive: Bool) -> String {
    if let stream {
      if stream.isAgentActive {
        return "Agent: \(stream.statusText)"
      }
      if stream.statusText.caseInsensitiveCompare("Live") == .orderedSame {
        let name = stream.title.trimmingCharacters(in: .whitespacesAndNewlines)
        if !name.isEmpty { return name }
      }
      return stream.statusText
    }
    switch tab {
    case .ios:
      if !localChatSupports(.ios), let remoteMac = remoteDevices.first(where: \.simulator) {
        return "Ready on \(remoteMac.machineName)"
      }
      return "Simulator & \(Brand.cloudName) iPhone"
    case .android:
      if !localChatSupports(.android), let remoteAndroid = remoteDevices.first(where: \.android) {
        return "Ready on \(remoteAndroid.machineName)"
      }
      return "Android emulator"
    case .desktop:
      if !localChatSupports(.screen), let remoteDesktop = remoteDevices.first(where: \.desktop) {
        return "Ready on \(remoteDesktop.machineName)"
      }
      return "Lane desktop screen"
    case .appControl:
      return isLive ? "App attached" : "Desktop & Electron apps"
    case .browser:
      return isLive ? "Browser & dev servers" : "Shared browser & dev servers"
    case .git:
      return "Changes, diffs & commits"
    case .files:
      return "Browse lane files"
    case .proof:
      return context.proofCount > 0
        ? "\(context.proofCount) artifact\(context.proofCount == 1 ? "" : "s") filed"
        : "Screenshots & recordings"
    case .pr:
      if let label = context.prLabel {
        return label
      }
      return "Open or create PR"
    case .chatInfo:
      return context.chatInfoCount > 0
        ? "\(context.chatInfoCount) item\(context.chatInfoCount == 1 ? "" : "s")"
        : "Agents, tasks & sources"
    }
  }

  private func footerBadge(for tab: WorkUnifiedToolTab, stream: WorkNowLiveStreamItem?) -> WorkToolTileFooter? {
    // Only show a machine footer when the tool runs on a DIFFERENT host than the
    // chat's workspace owner (e.g. Mac Studio on a Windows chat, or DAEX Cloud),
    // so every card doesn't redundantly repeat "your computer".
    func externalHost(_ candidate: String?) -> WorkToolTileFooter? {
      guard let candidate = candidate?.trimmingCharacters(in: .whitespacesAndNewlines), !candidate.isEmpty else {
        return nil
      }
      if candidate == Brand.cloudName {
        return WorkToolTileFooter(symbol: "cloud.fill", text: candidate, tint: ADEColor.accent)
      }
      if candidate.caseInsensitiveCompare(machineName.trimmingCharacters(in: .whitespacesAndNewlines)) != .orderedSame {
        return WorkToolTileFooter(symbol: "desktopcomputer", text: candidate, tint: ADEColor.textMuted)
      }
      return nil
    }

    if let stream {
      switch stream.kind {
      case .cloudIphone:
        return WorkToolTileFooter(symbol: "cloud.fill", text: Brand.cloudName, tint: ADEColor.accent)
      case .simulator(_, let remote):
        return externalHost(remote)
      case .android(_, let remote):
        return externalHost(remote)
      case .macDesktop(_, let remote, _):
        return externalHost(remote)
      case .appControl:
        return externalHost(stream.chip?.remote?.machineName)
      }
    }
    switch tab {
    case .ios:
      return localChatSupports(.ios) ? nil : externalHost(remoteDevices.first(where: \.simulator)?.machineName)
    case .android:
      return localChatSupports(.android) ? nil : externalHost(remoteDevices.first(where: \.android)?.machineName)
    case .desktop:
      return localChatSupports(.screen) ? nil : externalHost(remoteDevices.first(where: \.desktop)?.machineName)
    case .pr:
      guard let rawState = context.prState else { return nil }
      let label = lanePrStateLabel(rawState)
      let lower = rawState.lowercased()
      let tint: Color = lower.contains("merge") ? ADEColor.purpleAccent : (lower.contains("close") ? ADEColor.danger : ADEColor.success)
      return WorkToolTileFooter(symbol: "arrow.triangle.pull", text: label, tint: tint)
    case .git:
      if let branch = laneBranch, !branch.isEmpty {
        return WorkToolTileFooter(symbol: "arrow.triangle.branch", text: branch, tint: ADEColor.textMuted)
      }
      return nil
    case .browser:
      return snapshot.activeToolTabs.contains(.browser)
        ? WorkToolTileFooter(symbol: "dot.radiowaves.left.and.right", text: "Live", tint: tab.accentColor)
        : nil
    case .appControl, .files, .proof, .chatInfo:
      return nil
    }
  }
}

private struct WorkToolTileFooter: Equatable {
  let symbol: String
  let text: String
  let tint: Color
}

/// Compact horizontal Chat Info bar beneath the 3x3 Bento Grid (matches Astra's
/// 64–72pt horizontal bar recommendation instead of a giant empty rectangle).
private struct WorkChatInfoBentoRow: View {
  let subtitle: String
  let badgeText: String?
  let onTap: () -> Void

  @Environment(\.colorScheme) private var colorScheme

  var body: some View {
    let shape = RoundedRectangle(cornerRadius: 16, style: .continuous)
    Button(action: onTap) {
      HStack(spacing: 12) {
        WorkToolBrandMarkView(tab: .chatInfo, size: 22, colored: true)
        VStack(alignment: .leading, spacing: 2) {
          Text(WorkUnifiedToolTab.chatInfo.title)
            .font(.headline.weight(.semibold))
            .foregroundStyle(ADEColor.textPrimary)
          Text(subtitle)
            .font(.footnote)
            .foregroundStyle(ADEColor.textSecondary)
            .lineLimit(1)
        }
        Spacer(minLength: 8)
        if let badgeText {
          Text(badgeText)
            .font(.caption.weight(.bold).monospacedDigit())
            .foregroundStyle(colorScheme == .dark ? ADEColor.accent : ADEColor.textPrimary)
            .padding(.horizontal, 9)
            .padding(.vertical, 3.5)
            .background(ADEColor.accent.opacity(colorScheme == .dark ? 0.20 : 0.14), in: Capsule())
        }
        Image(systemName: "chevron.right")
          .font(.system(size: 13, weight: .semibold))
          .foregroundStyle(ADEColor.textMuted)
      }
      .padding(.horizontal, 16)
      .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .leading)
      .background(
        colorScheme == .dark ? ADEColor.cardBackground.opacity(0.76) : Color.white.opacity(0.80),
        in: shape
      )
      .overlay {
        shape.strokeBorder(
          colorScheme == .dark ? ADEColor.border.opacity(0.80) : ADEColor.border.opacity(0.60),
          lineWidth: 1
        )
      }
      .shadow(color: Color.black.opacity(colorScheme == .dark ? 0.16 : 0.04), radius: 4, y: 2)
      .contentShape(shape)
    }
    .buttonStyle(WorkToolBentoPressStyle())
    .accessibilityLabel("Chat Info, \(subtitle)")
    .accessibilityIdentifier("WorkToolsDrawer.Tile.chatInfo")
  }
}

/// One crisp frosted Bento card matching Desktop's `WorkToolPicker` `.ade-tool-tile`.
private struct WorkToolBentoTile: View {
  let tab: WorkUnifiedToolTab
  let isLive: Bool
  let isAgentActive: Bool
  let statusLine: String
  let footerBadge: WorkToolTileFooter?
  let badgeText: String?
  let platformLabel: String?
  let compact: Bool
  let onTap: () -> Void

  @Environment(\.colorScheme) private var colorScheme
  @Environment(\.accessibilityReduceMotion) private var reduceMotion

  private var halo: Color { tab.haloColor(platformLabel: platformLabel) }

  private var cardFill: Color {
    if colorScheme == .dark {
      return ADEColor.cardBackground.opacity(isLive ? 0.84 : 0.74)
    }
    return Color.white.opacity(isLive ? 0.88 : 0.78)
  }

  private var borderStroke: Color {
    if isAgentActive {
      return halo.opacity(colorScheme == .dark ? 0.72 : 0.65)
    }
    if isLive {
      return halo.opacity(colorScheme == .dark ? 0.48 : 0.42)
    }
    return colorScheme == .dark ? ADEColor.border.opacity(0.75) : ADEColor.border.opacity(0.58)
  }

  var body: some View {
    let radius: CGFloat = compact ? 14 : 16
    let shape = RoundedRectangle(cornerRadius: radius, style: .continuous)

    Button(action: onTap) {
      VStack(alignment: .leading, spacing: compact ? 5 : 7) {
        HStack(alignment: .center, spacing: 8) {
          WorkToolBrandMarkView(
            tab: tab,
            size: compact ? 18 : 22,
            colored: true,
            platformLabel: platformLabel
          )
          Text(tab.title)
            .font((compact ? Font.subheadline : Font.headline).weight(.semibold))
            .foregroundStyle(ADEColor.textPrimary)
            .lineLimit(1)
            .minimumScaleFactor(0.85)
          Spacer(minLength: 4)
          if let badgeText {
            Text(badgeText)
              .font(.caption2.weight(.bold).monospacedDigit())
              .foregroundStyle(colorScheme == .dark ? halo : ADEColor.textPrimary)
              .padding(.horizontal, 7)
              .padding(.vertical, 2.5)
              .background(halo.opacity(colorScheme == .dark ? 0.20 : 0.16), in: Capsule())
          } else if isLive || isAgentActive {
            HStack(spacing: 4) {
              Circle()
                .fill(isAgentActive ? ADEColor.accent : (tab == .ios || tab == .android ? ADEColor.success : halo))
                .frame(width: 7, height: 7)
              if !compact, isLive, !isAgentActive {
                Text("Live")
                  .font(.caption2.weight(.semibold))
                  .foregroundStyle(colorScheme == .dark ? ADEColor.textSecondary : ADEColor.textMuted)
              }
            }
          }
        }

        Text(statusLine)
          .font(compact ? .caption : .footnote)
          .foregroundStyle(
            isAgentActive
              ? ADEColor.accentText
              : (isLive ? ADEColor.textPrimary : ADEColor.textSecondary)
          )
          .lineLimit(compact ? 1 : 2)
          .multilineTextAlignment(.leading)

        Spacer(minLength: 0)

        if let footer = footerBadge {
          HStack(spacing: 4) {
            Image(systemName: footer.symbol)
              .font(.system(size: 10, weight: .semibold))
            Text(footer.text)
              .font(.caption2.weight(.medium))
              .lineLimit(1)
              .truncationMode(.tail)
          }
          .foregroundStyle(footer.tint)
        }
      }
      .padding(compact ? 11 : 14)
      .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
      .background {
        ZStack(alignment: .topTrailing) {
          shape.fill(cardFill)
          if isLive || isAgentActive {
            RadialGradient(
              colors: [halo.opacity(colorScheme == .dark ? 0.14 : 0.09), .clear],
              center: .topTrailing,
              startRadius: 4,
              endRadius: 110
            )
            .clipShape(shape)
          }
        }
      }
      .overlay {
        shape.strokeBorder(borderStroke, lineWidth: isAgentActive ? 1.5 : 1)
      }
      .overlay {
        if isAgentActive && !reduceMotion {
          WorkToolAgentHaloOverlay(color: halo, cornerRadius: radius)
        }
      }
      .shadow(
        color: Color.black.opacity(colorScheme == .dark ? 0.16 : 0.04),
        radius: 4,
        y: 2
      )
      .contentShape(shape)
    }
    .buttonStyle(WorkToolBentoPressStyle())
    .accessibilityLabel(
      [tab.title, statusLine, footerBadge?.text].compactMap { $0 }.joined(separator: ", ")
    )
    .accessibilityIdentifier("WorkToolsDrawer.Tile.\(tab.rawValue)")
  }
}

/// Subtle, tactile press feedback (0.98 scale) without disturbing layout.
private struct WorkToolBentoPressStyle: ButtonStyle {
  func makeBody(configuration: Configuration) -> some View {
    configuration.label
      .scaleEffect(configuration.isPressed ? 0.98 : 1.0)
      .opacity(configuration.isPressed ? 0.92 : 1.0)
      .animation(.easeOut(duration: 0.09), value: configuration.isPressed)
  }
}

/// GPU-friendly rotating conic perimeter highlight shown ONLY when an agent is
/// actively driving this tool. Automatically pauses on Reduce Motion, Low Power
/// Mode, and inactive scenes.
private struct WorkToolAgentHaloOverlay: View {
  let color: Color
  let cornerRadius: CGFloat

  @Environment(\.scenePhase) private var scenePhase
  @State private var angle: Double = 0
  @State private var isLowPowerMode = ProcessInfo.processInfo.isLowPowerModeEnabled

  private var shouldAnimate: Bool {
    scenePhase == .active && !isLowPowerMode
  }

  var body: some View {
    let shape = RoundedRectangle(cornerRadius: cornerRadius, style: .continuous)
    AngularGradient(
      gradient: Gradient(stops: [
        .init(color: .clear, location: 0.0),
        .init(color: .clear, location: 0.72),
        .init(color: color.opacity(0.95), location: 0.90),
        .init(color: .clear, location: 1.0),
      ]),
      center: .center,
      angle: .degrees(angle)
    )
    .mask(shape.strokeBorder(lineWidth: 2))
    .allowsHitTesting(false)
    .onReceive(NotificationCenter.default.publisher(for: .NSProcessInfoPowerStateDidChange)) { _ in
      isLowPowerMode = ProcessInfo.processInfo.isLowPowerModeEnabled
    }
    .onAppear {
      guard shouldAnimate else { return }
      withAnimation(.linear(duration: 3.2).repeatForever(autoreverses: false)) {
        angle = 360
      }
    }
    .onChange(of: shouldAnimate) { _, active in
      if active {
        angle = 0
        withAnimation(.linear(duration: 3.2).repeatForever(autoreverses: false)) {
          angle = 360
        }
      } else {
        var tx = Transaction(animation: nil)
        tx.disablesAnimations = true
        withTransaction(tx) { angle = 0 }
      }
    }
  }
}

// MARK: - Unified Empty, Connecting & Unavailable State View

/// Adaptive Light/Dark state surface shared across all Work tools when a device
/// or surface is loading, offline, incompatible, or empty — replaces narrow black
/// handset silhouettes and generic flat cards.
struct WorkToolStateView: View {
  let tab: WorkUnifiedToolTab
  let title: String
  let subtitle: String
  var loading: Bool = false
  var platformLabel: String? = nil
  var primaryTitle: String? = nil
  var primarySymbol: String? = nil
  var onPrimary: (() -> Void)? = nil
  var secondaryTitle: String? = nil
  var onSecondary: (() -> Void)? = nil

  @Environment(\.colorScheme) private var colorScheme

  var body: some View {
    let halo = tab.haloColor(platformLabel: platformLabel)
    VStack(spacing: 18) {
      Spacer(minLength: 12)
      ZStack {
        Circle()
          .fill(halo.opacity(colorScheme == .dark ? 0.18 : 0.12))
          .frame(width: 68, height: 68)
          .overlay(Circle().strokeBorder(halo.opacity(0.42), lineWidth: 1.25))
        if loading {
          ProgressView()
            .tint(halo)
        } else {
          WorkToolBrandMarkView(tab: tab, size: 28, colored: true, platformLabel: platformLabel)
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
      .frame(maxWidth: 340)

      VStack(spacing: 10) {
        if let primaryTitle, let primarySymbol, let onPrimary {
          Button {
            ADEHaptics.light()
            onPrimary()
          } label: {
            Label(primaryTitle, systemImage: primarySymbol)
              .font(.subheadline.weight(.semibold))
              .foregroundStyle(.white)
              .padding(.horizontal, 20)
              .frame(minHeight: 44)
              .background(halo, in: Capsule(style: .continuous))
              .shadow(color: halo.opacity(colorScheme == .dark ? 0.30 : 0.20), radius: 8, y: 3)
          }
          .buttonStyle(.plain)
        }
        if let secondaryTitle, let onSecondary {
          Button {
            ADEHaptics.light()
            onSecondary()
          } label: {
            Text(secondaryTitle)
              .font(.subheadline.weight(.medium))
              .foregroundStyle(ADEColor.accentText)
              .padding(.horizontal, 16)
              .frame(minHeight: 40)
          }
          .buttonStyle(.plain)
        }
      }
      .padding(.top, 2)

      Spacer(minLength: 24)
    }
    .padding(24)
    .frame(maxWidth: .infinity, maxHeight: .infinity)
  }
}
