import SwiftUI

// MARK: - Isolated "Now Live" Stream State (Zero Chat Scroll Jank)
//
// Replaces the noisy wrapping `WorkLaneToolChips` row with ONE calm, compact
// Dynamic-Island-style "Now Live" floating pill shown ONLY when a visual stream
// is actively running (including DAEX Cloud iPhone!).
//
// Performance contract:
// - `WorkNowLivePillStore` publishes ONLY an `Equatable` `WorkNowLivePillSnapshot`
//   (no fps, bitrate, or heartbeat timestamps).
// - `WorkChatSessionView` NEVER observes this store directly — ONLY two tiny
//   leaf views observe it:
//     1. `WorkNowLiveFloatingPill` (above the composer)
//     2. `WorkToolsHeaderButton` (the glowing tucked/live dot on `sidebar.right`)
// - Swipe-to-dismiss smoothly tucks the pill into the glowing dot on the header
//   Tools button; it stays tucked until a NEW stream starts or the user taps
//   the Tools button.

/// One actively running visual stream eligible for the "Now Live" floating pill.
struct WorkNowLiveStreamItem: Identifiable, Equatable {
  enum Kind: Equatable, Hashable {
    case simulator(laneId: String, remoteMachine: String?)
    case cloudIphone(phoneId: String)
    case android(laneId: String, remoteMachine: String?)
    case macDesktop(laneId: String, remoteMachine: String?, platformLabel: String?)
    case appControl(laneId: String)
  }

  let id: String
  let kind: Kind
  /// Short device/surface name (e.g. "iPhone 17 Pro", "Cloud iPhone", "macOS").
  let title: String
  /// Short status suffix (e.g. "Live", "Agent driving…", "Starting…").
  let statusText: String
  let symbolName: String
  let isAgentActive: Bool
  /// Optional matching `WorkToolChip` for local/remote simulator/desktop/app opens.
  let chip: WorkToolChip?

  var unifiedTab: WorkUnifiedToolTab {
    switch kind {
    case .simulator, .cloudIphone: return .ios
    case .android: return .android
    case .macDesktop: return .desktop
    case .appControl: return .appControl
    }
  }
}

/// Narrow snapshot observed by `WorkNowLiveFloatingPill` and `WorkToolsHeaderButton`.
struct WorkNowLivePillSnapshot: Equatable {
  let streams: [WorkNowLiveStreamItem]
  /// Active tool tabs (including non-visual tools like Browser tabs) for live
  /// indicator dots inside the Tools drawer & header button.
  let activeToolTabs: Set<WorkUnifiedToolTab>

  var primary: WorkNowLiveStreamItem? { streams.first }
  var extraCount: Int { max(0, streams.count - 1) }
  var streamIds: Set<String> { Set(streams.map(\.id)) }
  var hasVisualStream: Bool { !streams.isEmpty }
  var hasAnyActiveTool: Bool { !streams.isEmpty || !activeToolTabs.isEmpty }

  static let empty = WorkNowLivePillSnapshot(streams: [], activeToolTabs: [])
}

/// Builds the calm visual-stream list from `WorkLaneToolsModel`'s chips +
/// `CloudIphoneLiveStore`'s live badge. Pure & deterministic so it can be unit-tested.
func workNowLiveSnapshot(
  chips: [WorkToolChip],
  cloudIphone: CloudIphoneLiveBadge?,
  appleOwnerActive: Bool = false,
  androidOwnerActive: Bool = false
) -> WorkNowLivePillSnapshot {
  var streams: [WorkNowLiveStreamItem] = []
  var activeTabs: Set<WorkUnifiedToolTab> = []

  // Cloud iPhone first when live for this account.
  if let cloud = cloudIphone, cloud.isReady || cloud.isStarting {
    activeTabs.insert(.ios)
    streams.append(WorkNowLiveStreamItem(
      id: "cloud-iphone|\(cloud.phoneId)",
      kind: .cloudIphone(phoneId: cloud.phoneId),
      title: "\(Brand.cloudName) iPhone",
      statusText: cloud.isStarting ? "Starting…" : "Live",
      symbolName: "iphone.gen3",
      isAgentActive: false,
      chip: nil
    ))
  }

  for chip in chips {
    switch chip.kind {
    case .simulator(let name, let family):
      activeTabs.insert(.ios)
      let remoteName = chip.remote?.machineName
      let title = remoteName.map { "\(appleDeviceChipModelName(name)) · \($0)" } ?? name
      streams.append(WorkNowLiveStreamItem(
        id: chip.id,
        kind: .simulator(laneId: chip.remote?.laneId ?? "", remoteMachine: remoteName),
        title: title,
        statusText: appleOwnerActive ? "Agent active" : "Live",
        symbolName: appleDeviceFamilySymbol(family),
        isAgentActive: appleOwnerActive,
        chip: chip
      ))
    case .android(let name, let live):
      activeTabs.insert(.android)
      if live {
        let remoteName = chip.remote?.machineName
        let title = remoteName.map { "\(name) · \($0)" } ?? name
        streams.append(WorkNowLiveStreamItem(
          id: chip.id,
          kind: .android(laneId: chip.remote?.laneId ?? "", remoteMachine: remoteName),
          title: title,
          statusText: androidOwnerActive ? "Agent active" : "Live",
          symbolName: "smartphone",
          isAgentActive: androidOwnerActive,
          chip: chip
        ))
      }
    case .macDesktop(let streamLive, let agentDriving):
      activeTabs.insert(.desktop)
      if streamLive || agentDriving {
        let remoteName = chip.remote?.machineName
        let platform = chip.desktopPlatformLabel ?? "macOS"
        let title = remoteName.map { "\(platform) · \($0)" } ?? "\(platform) Desktop"
        streams.append(WorkNowLiveStreamItem(
          id: chip.id,
          kind: .macDesktop(laneId: chip.remote?.laneId ?? "", remoteMachine: remoteName, platformLabel: chip.desktopPlatformLabel),
          title: title,
          statusText: agentDriving ? "Agent driving…" : "Live",
          symbolName: chip.symbolName,
          isAgentActive: agentDriving,
          chip: chip
        ))
      }
    case .appControl(let live):
      activeTabs.insert(.appControl)
      if live {
        streams.append(WorkNowLiveStreamItem(
          id: chip.id,
          kind: .appControl(laneId: chip.remote?.laneId ?? ""),
          title: chip.remote.map { "App Control · \($0.machineName)" } ?? "App Control",
          statusText: "Live",
          symbolName: "macwindow",
          isAgentActive: false,
          chip: chip
        ))
      }
    case .browser:
      // Browser tabs show a subtle dot on the Tools button & tab bar, never a
      // noisy visual-stream floating pill.
      activeTabs.insert(.browser)
    }
  }

  return WorkNowLivePillSnapshot(streams: streams, activeToolTabs: activeTabs)
}

/// Narrow per-chat store observed ONLY by the floating pill and the header
/// Tools button's live dot. Never observed by `WorkChatSessionView`.
@MainActor
final class WorkNowLivePillStore: ObservableObject {
  @Published private(set) var snapshot: WorkNowLivePillSnapshot = .empty
  /// True after the user swipes the pill away; clears automatically whenever a
  /// brand-new visual stream starts or the user taps the tucked Tools button.
  @Published private(set) var isDismissed = false

  private var dismissedStreamIds: Set<String> = []

  var isPillVisible: Bool { snapshot.hasVisualStream && !isDismissed }
  var isTuckedInHeader: Bool { snapshot.hasVisualStream && isDismissed }
  var hasActiveIndicator: Bool { snapshot.hasAnyActiveTool }

  func update(_ next: WorkNowLivePillSnapshot) {
    let nextIds = next.streamIds
    if !nextIds.isEmpty {
      // A brand-new stream not yet dismissed brings the pill back cleanly.
      let hasNewStream = !nextIds.subtracting(dismissedStreamIds).isEmpty
      if isDismissed && hasNewStream {
        isDismissed = false
        dismissedStreamIds = []
      }
    } else {
      // All visual streams stopped: reset dismiss state for next session.
      if isDismissed { isDismissed = false }
      if !dismissedStreamIds.isEmpty { dismissedStreamIds = [] }
    }
    if snapshot != next {
      snapshot = next
    }
  }

  func dismissToHeader() {
    dismissedStreamIds = snapshot.streamIds
    if !isDismissed { isDismissed = true }
  }

  func revealFromHeader() {
    dismissedStreamIds = []
    if isDismissed { isDismissed = false }
  }
}

// MARK: - Calm Single "Now Live" Floating Pill View

/// Compact Dynamic-Island-style live pill that sits INLINE on the chat's single
/// composer pill row (same height & glass capsule as Chat Info and PR pills —
/// never stacked in a separate row above notices!). Swipe horizontally to tuck
/// it into the glowing Tools button.
struct WorkNowLiveFloatingPill: View {
  @ObservedObject var store: WorkNowLivePillStore
  let onOpenStream: (WorkNowLiveStreamItem) -> Void

  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @State private var dragX: CGFloat = 0
  @State private var pulse = false

  var body: some View {
    if store.isPillVisible, let primary = store.snapshot.primary {
      HStack(spacing: 0) {
        Button {
          ADEHaptics.light()
          onOpenStream(primary)
        } label: {
          HStack(spacing: 6) {
            liveDot(accent: primary.isAgentActive ? ADEColor.accent : ADEColor.success)
            Image(systemName: primary.symbolName)
              .font(.system(size: 11.5, weight: .semibold))
              .foregroundStyle(ADEColor.textPrimary)
            Text(primary.title)
              .font(.caption.weight(.semibold))
              .foregroundStyle(ADEColor.textPrimary)
              .lineLimit(1)
              .truncationMode(.tail)
            if primary.isAgentActive {
              Text("·")
                .font(.caption.weight(.bold))
                .foregroundStyle(ADEColor.textMuted)
              Text(primary.statusText)
                .font(.caption.weight(.medium))
                .foregroundStyle(ADEColor.accent)
                .lineLimit(1)
            }
          }
          .padding(.leading, 10)
          .padding(.trailing, store.snapshot.extraCount > 0 ? 7 : 11)
          .frame(height: workChatComposerChipRowHeight)
          .contentShape(Rectangle())
        }
        .buttonStyle(.plain)

        if store.snapshot.extraCount > 0 {
          Divider()
            .frame(height: 14)
            .overlay(ADEColor.border.opacity(0.6))
          ADEMenu {
            Section("Live streams") {
              ForEach(store.snapshot.streams) { item in
                Button {
                  ADEHaptics.light()
                  onOpenStream(item)
                } label: {
                  Label("\(item.title) · \(item.statusText)", systemImage: item.symbolName)
                }
              }
            }
          } label: {
            Text("+\(store.snapshot.extraCount)")
              .font(.caption2.weight(.bold).monospacedDigit())
              .foregroundStyle(ADEColor.accent)
              .padding(.horizontal, 8)
              .frame(height: workChatComposerChipRowHeight)
              .contentShape(Rectangle())
          }
          .accessibilityLabel("\(store.snapshot.extraCount) more live streams")
        }
      }
      .workChatGlass(in: Capsule(style: .continuous), interactive: true)
      .overlay(
        Capsule(style: .continuous)
          .strokeBorder(
            (primary.isAgentActive ? ADEColor.accent : ADEColor.success).opacity(0.36),
            lineWidth: 1
          )
      )
      .offset(x: dragX)
      .opacity(max(0.2, 1.0 - abs(dragX) / 140.0))
      .highPriorityGesture(
        DragGesture(minimumDistance: 14)
          .onChanged { value in
            guard abs(value.translation.width) > abs(value.translation.height) else { return }
            dragX = value.translation.width
          }
          .onEnded { value in
            let threshold: CGFloat = 56
            if abs(value.translation.width) >= threshold || abs(value.predictedEndTranslation.width) >= 120 {
              ADEHaptics.light()
              withAnimation(reduceMotion ? nil : .spring(response: 0.28, dampingFraction: 0.85)) {
                store.dismissToHeader()
                dragX = 0
              }
            } else {
              withAnimation(reduceMotion ? nil : .spring(response: 0.3, dampingFraction: 0.82)) {
                dragX = 0
              }
            }
          }
      )
      .transition(reduceMotion ? .opacity : .scale(scale: 0.88, anchor: .trailing).combined(with: .opacity))
      .accessibilityElement(children: .contain)
      .accessibilityLabel("\(primary.title), \(primary.statusText). Swipe to tuck into Tools.")
      .accessibilityIdentifier("Work.NowLivePill")
    }
  }

  private func liveDot(accent: Color) -> some View {
    ZStack {
      if !reduceMotion {
        Circle()
          .fill(accent.opacity(0.35))
          .frame(width: 11, height: 11)
          .scaleEffect(pulse ? 1.25 : 0.75)
          .opacity(pulse ? 0.15 : 0.65)
          .onAppear {
            withAnimation(.easeInOut(duration: 1.4).repeatForever(autoreverses: true)) {
              pulse = true
            }
          }
      }
      Circle()
        .fill(accent)
        .frame(width: 6.5, height: 6.5)
    }
    .frame(width: 11, height: 11)
    .accessibilityHidden(true)
  }
}

/// Isolated leaf container so `WorkChatSessionView` never subscribes to
/// `WorkNowLivePillStore.objectWillChange`, yet the single horizontal composer
/// pill row still appears when ONLY a live stream is active (no PR/ChatInfo pills).
struct WorkComposerPillRowVisibilityHost<Content: View>: View {
  @ObservedObject var store: WorkNowLivePillStore
  let allowLivePill: Bool
  let hasOtherRowContent: Bool
  @ViewBuilder let content: (_ livePillVisible: Bool) -> Content

  var body: some View {
    let showLive = allowLivePill && store.isPillVisible
    if hasOtherRowContent || showLive {
      content(showLive)
    }
  }
}

/// Companion leaf host for the floating jump-to-latest button so it hides when
/// the composer pill row is already shown solely for a live stream pill (never
/// rendering two jump buttons at once, without forcing `WorkChatSessionView`
/// to subscribe to `WorkNowLivePillStore`).
struct WorkComposerFloatingJumpOverlayHost<Content: View>: View {
  @ObservedObject var store: WorkNowLivePillStore
  let allowLivePill: Bool
  let hasOtherRowContent: Bool
  let jumpVisible: Bool
  @ViewBuilder let content: () -> Content

  var body: some View {
    let pillRowVisible = hasOtherRowContent || (allowLivePill && store.isPillVisible)
    if !pillRowVisible, jumpVisible {
      content()
    }
  }
}

/// Isolated background poller host mounted behind `WorkChatSessionView` so
/// `WorkLaneToolsModel`'s 10 s poll and `CloudIphoneLiveStore` updates NEVER
/// trigger a body evaluation of `WorkChatSessionView` or its transcript!
struct WorkLaneToolsIsolatedPoller: View {
  let laneId: String
  let chatSessionId: String
  let enabled: Bool
  let remoteDevices: [WorkRemoteWorkDevice]
  let duoPane: DuoWorkPaneModel?
  let relay: WorkChatToolsRelay?
  let livePillStore: WorkNowLivePillStore
  #if DEBUG
  var preview: WorkLaneToolsPreview? = nil
  #endif

  @StateObject private var model = WorkLaneToolsModel()
  @ObservedObject private var cloudLive = CloudIphoneLiveStore.shared
  @ObservedObject private var syncPublishes = SyncMenuSafePublisher.shared
  @Environment(\.scenePhase) private var scenePhase

  private var syncService: SyncService { syncPublishes.service }

  private var toolsPresenterModifier: WorkLaneToolsPresenter {
    #if DEBUG
    WorkLaneToolsPresenter(
      model: model,
      laneId: laneId,
      chatSessionId: chatSessionId,
      enabled: enabled,
      remoteDevices: remoteDevices,
      duoPane: duoPane,
      relay: relay,
      preview: preview
    )
    #else
    WorkLaneToolsPresenter(
      model: model,
      laneId: laneId,
      chatSessionId: chatSessionId,
      enabled: enabled,
      remoteDevices: remoteDevices,
      duoPane: duoPane,
      relay: relay
    )
    #endif
  }

  var body: some View {
    Color.clear
      .frame(width: 0, height: 0)
      .modifier(toolsPresenterModifier)
      .onChange(of: chatSessionId) { _, _ in
        livePillStore.update(.empty)
      }
      .onChange(of: model.chips, initial: true) { _, chips in
        publishPill(chips: chips, cloud: cloudLive.badge)
      }
      .onChange(of: model.appleStatus?.owner) { _, _ in
        publishPill(chips: model.chips, cloud: cloudLive.badge)
      }
      .onChange(of: model.androidStatus?.owner) { _, _ in
        publishPill(chips: model.chips, cloud: cloudLive.badge)
      }
      .onChange(of: cloudLive.badge) { _, cloud in
        publishPill(chips: model.chips, cloud: cloud)
      }
      .onAppear {
        relay?.openLiveStream = { [weak model = self.model] item in
          openStream(item, model: model)
        }
        relay?.latestSeed = { [weak model = self.model] in
          DuoToolSeed(
            appleStatus: model?.appleStatus,
            macDesktop: model?.macDesktopState,
            appControl: model?.appControlState,
            appControlStream: model?.appControlStream ?? false,
            macDesktopStream: syncService.supportsMacDesktopStream(laneId: laneId),
            androidStatus: model?.androidStatus,
            cloudIphoneStatus: CloudIphoneLiveStore.shared.latestStatus
          )
        }
      }
      .task(id: "\(chatSessionId)|\(enabled)|\(scenePhase == .active)") {
        guard enabled, !chatSessionId.isEmpty, scenePhase == .active else { return }
        // Periodically refresh Cloud iPhone status while this chat is foregrounded
        // so phones started mid-chat appear in the Now Live pill and phones that
        // idle-stop disappear promptly (paused when backgrounded).
        while !Task.isCancelled {
          let hasPhoneFeature = AccountCloudStore.shared.account?.phoneOn == true
            || CloudIphoneLiveStore.shared.badge != nil
          if hasPhoneFeature, syncService.supportsCloudIphone(sessionId: chatSessionId) {
            let gen = CloudIphoneLiveStore.shared.generation
            if let status = try? await syncService.fetchCloudIphoneStatus(sessionId: chatSessionId) {
              CloudIphoneLiveStore.shared.noteStatus(status, generation: gen)
            }
          }
          let intervalNs: UInt64 = CloudIphoneLiveStore.shared.badge != nil
            ? 15_000_000_000
            : 30_000_000_000
          do {
            try await Task.sleep(nanoseconds: intervalNs)
          } catch {
            return
          }
        }
      }
  }

  private func publishPill(chips: [WorkToolChip], cloud: CloudIphoneLiveBadge?) {
    let appleOwnerActive = model.appleStatus?.owner != nil
    let androidOwnerActive = model.androidStatus?.owner != nil
    let snap = workNowLiveSnapshot(
      chips: chips,
      cloudIphone: cloud,
      appleOwnerActive: appleOwnerActive,
      androidOwnerActive: androidOwnerActive
    )
    livePillStore.update(snap)
  }

  private func openStream(_ item: WorkNowLiveStreamItem, model: WorkLaneToolsModel?) {
    switch item.kind {
    case .cloudIphone:
      if let duoPane {
        duoPane.open(.cloudIphone, origin: .bottomLeading)
      } else {
        LiveStage.shared.open(
          .cloudIphone(CloudIphoneLiveStore.shared.latestStatus),
          laneId: laneId,
          chatSessionId: chatSessionId,
          fromPane: false,
          onClose: nil,
          sourceContext: relay?.makeSourceContext?()
        )
      }
    default:
      guard let chip = item.chip else { return }
      if let duoPane {
        // On Duo / iPad, ALWAYS open through duoPane (both local AND remote
        // streams like Mac Studio on a Windows chat) so Placement (Beside /
        // Above / Full screen) is honored seamlessly from the first frame!
        let targetLane = chip.remote?.laneId ?? laneId
        let supportsDesktopStream = chip.remote != nil || syncService.supportsMacDesktopStream(laneId: targetLane)
        duoPane.open(
          chip: chip,
          tools: model ?? self.model,
          localLaneId: laneId,
          macDesktopStream: supportsDesktopStream,
          origin: .bottomLeading
        )
      } else if chip.remote != nil {
        model?.open(chip, macDesktopStream: true)
      } else {
        model?.open(chip, macDesktopStream: syncService.supportsMacDesktopStream(laneId: laneId))
      }
    }
  }
}
