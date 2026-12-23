import Foundation
import SwiftUI
import UIKit

// MARK: - Cloud iPhone Live Store (narrow publisher for Now Live pill & LiveStage)

/// Narrow, Equatable summary of the account's live DAEX Cloud iPhone.
/// Published only when user-visible state changes so chat transcripts never
/// re-diff on 30 s status heartbeats.
struct CloudIphoneLiveBadge: Equatable {
  let phoneId: String
  let device: String
  /// `starting` or `ready`.
  let state: String
  let idleSeconds: Int
  let chatSessionId: String?

  var deviceName: String { cloudIphoneDeviceName(device) }
  var isReady: Bool { state == "ready" }
  var isStarting: Bool { state == "starting" }
}

/// The phone's idle stop in seconds: the server's word for it (NoMac 120, Revyl 300),
/// else NoMac's 120 s (matching PR #3146 `cloudIphoneIdleMinutes(_:)`).
func cloudIphoneIdleSeconds(_ phone: CloudIphoneStatus.Phone?) -> Int {
  guard let seconds = phone?.idleSeconds, seconds > 0 else { return 120 }
  return seconds
}

/// Shared live state of the account's DAEX Cloud iPhone (mirroring Desktop's
/// `cloudPhoneLive.ts`). Tracks `personAt` and provider-aware
/// idle deadlines (NoMac 120 s vs Revyl 300 s) without polling on its own.
@MainActor
final class CloudIphoneLiveStore: ObservableObject {
  static let shared = CloudIphoneLiveStore()

  /// Narrow badge observed by the Now Live pill and Tools drawer indicator dot.
  @Published private(set) var badge: CloudIphoneLiveBadge?
  /// Last status read (not published directly so raw heartbeat fields never
  /// trigger unrelated view invalidations).
  private(set) var latestStatus: CloudIphoneStatus?
  private(set) var readAt: Date?
  /// When the person last tapped/drove the Cloud iPhone or tapped Keep on.
  @Published private(set) var personAt: Date?

  /// Monotonic counter incremented on `clear()` (account sign-out/switch) so
  /// in-flight status polls started before sign-out cannot repopulate state.
  private(set) var generation: Int = 0

  private init() {}

  func noteStatus(_ status: CloudIphoneStatus, readAt: Date = Date(), generation expectedGeneration: Int? = nil) {
    if let expectedGeneration, expectedGeneration != generation { return }
    let samePhone = latestStatus?.phone?.id != nil && latestStatus?.phone?.id == status.phone?.id
    latestStatus = status
    self.readAt = readAt
    if !samePhone {
      personAt = nil
    }
    let nextBadge: CloudIphoneLiveBadge?
    if let phone = status.phone, !phone.id.isEmpty, phone.state == "ready" || phone.state == "starting" {
      nextBadge = CloudIphoneLiveBadge(
        phoneId: phone.id,
        device: phone.device,
        state: phone.state,
        idleSeconds: cloudIphoneIdleSeconds(phone),
        chatSessionId: status.chatSessionId
      )
    } else {
      nextBadge = nil
    }
    if badge != nextBadge {
      badge = nextBadge
    }
  }

  func clear() {
    generation &+= 1
    latestStatus = nil
    readAt = nil
    if personAt != nil { personAt = nil }
    if badge != nil { badge = nil }
  }

  /// Stamps `personAt` when the user touches the Cloud iPhone or presses Keep on.
  /// Throttled to 1 s so pointer drags never spam publishes.
  func notePersonInteraction(now: Date = Date()) {
    if let previous = personAt, now.timeIntervalSince(previous) < 1.0 { return }
    personAt = now
  }

  /// Earliest time the provider stops the phone with no taps or agent calls,
  /// using PR #3146's per-provider `idleSeconds` (NoMac 120 s, Revyl 300 s).
  func idleStopDate(for status: CloudIphoneStatus?) -> Date? {
    guard let status, let phone = status.phone, phone.state == "ready" else { return nil }
    let brainMs = status.lastActivityAt ?? 0
    let personMs = (personAt?.timeIntervalSince1970 ?? 0) * 1000
    let readyMs = phone.readyAt ?? 0
    let lastMs = max(brainMs, personMs, readyMs)
    guard lastMs > 0 else { return nil }
    let idleMs = Double(cloudIphoneIdleSeconds(phone)) * 1000
    let maxCapMs = readyMs > 0 ? readyMs + 120 * 60 * 1000 : Double.greatestFiniteMagnitude
    let stopMs = min(lastMs + idleMs, maxCapMs)
    if let readAt, readAt.timeIntervalSince1970 * 1000 > stopMs + 30_000 {
      // A read well past the local deadline still found it on: another machine's agent is using it.
      return nil
    }
    return Date(timeIntervalSince1970: stopMs / 1000)
  }
}

// MARK: - Control

/// Whether this viewer only watches the Cloud iPhone or drives it: the same two
/// modes, and the same way in, as the simulator's and the emulator's viewers.
/// While it watches, the page takes no touches.
@MainActor
final class CloudIphoneControl: ObservableObject, LiveStageControlModel {
  @Published private(set) var mode: AppleDeviceViewerMode = .watching
  /// Why Control cannot be offered, or nil when it can.
  @Published var controlBlocker: String?

  private let sessionId: String
  private let syncService: SyncService
  private let agentHold = DeviceAgentHold()
  private var startedAt = Date.distantPast

  init(sessionId: String, syncService: SyncService) {
    self.sessionId = sessionId
    self.syncService = syncService
  }

  func beginControl() {
    guard mode == .watching, controlBlocker == nil else { return }
    startedAt = Date()
    set(.controlling)
  }

  func endControl() {
    guard mode == .controlling else { return }
    set(.watching)
  }

  /// Control hands itself back after five minutes without a touch, as in the
  /// other viewers. The phone's own idle stop is sooner, unless an agent uses it.
  func endIfIdle(lastTouch: Date?, now: Date = Date()) -> Bool {
    let last = max(startedAt, lastTouch ?? .distantPast)
    guard mode == .controlling, now.timeIntervalSince(last) >= AppleDeviceViewerModel.controlIdleTimeout else { return false }
    endControl()
    return true
  }

  func clearNotice() {}

  private func set(_ next: AppleDeviceViewerMode) {
    mode = next
    agentHold.set(next == .controlling, chatSessionId: sessionId, noun: "\(Brand.cloudName) iPhone", using: syncService)
  }
}

// MARK: - LiveStage Cloud iPhone Viewer

/// Edge-to-edge DAEX Cloud iPhone viewer hosted directly on `LiveStage`
/// (full-screen on iPhone, beside/above/fullScreen on iPad & foldable Duo —
/// zero reconnects on fold, rotation, or placement changes). One Floating Orb
/// opens the shared 6-slot `LiveStageOrbMenu`; nothing else stays on the stage.
struct CloudIphoneLiveViewer: View {
  let laneId: String
  let sessionId: String
  var initialStatus: CloudIphoneStatus?
  var presentation: LiveStagePresentation = .fullScreen
  var chromeInsets: EdgeInsets?
  #if DEBUG
  var previewStatus: CloudIphoneStatus?
  #endif

  @StateObject private var model: CloudIphoneModel
  @StateObject private var control: CloudIphoneControl
  @ObservedObject private var accountStore = AccountCloudStore.shared
  @ObservedObject private var liveStore = CloudIphoneLiveStore.shared
  @ObservedObject private var holds = WorkChatToolHoldsStore.shared
  @Environment(\.scenePhase) private var scenePhase
  @Environment(\.liveStageClose) private var stageClose
  @Environment(\.liveStageContext) private var stageContext
  @Environment(\.livePaneFocused) private var focusedPane
  @Environment(\.liveStageHidesStatusBar) private var hidesStatusBar

  @State private var menuOpen = false
  @State private var pollGeneration = 0
  @State private var hint: String?
  /// A finger held on the picture while watching, filling toward Control.
  @State private var holdLocation: CGPoint?
  @State private var holdProgress: CGFloat = 0
  @State private var touchMarks: [AppleTouchMark] = []
  @State private var tracker = LiveStageTouchTracker()
  @State private var keepingAlive = false
  @State private var cloudInspectorPresented = false

  private let syncService: SyncService
  private let reads: Bool

  #if DEBUG
  init(
    laneId: String,
    sessionId: String,
    initialStatus: CloudIphoneStatus?,
    presentation: LiveStagePresentation = .fullScreen,
    chromeInsets: EdgeInsets? = nil,
    syncService: SyncService,
    previewStatus: CloudIphoneStatus? = nil
  ) {
    self.laneId = laneId
    self.sessionId = sessionId
    self.initialStatus = initialStatus
    self.presentation = presentation
    self.chromeInsets = chromeInsets
    self.syncService = syncService
    self.previewStatus = previewStatus
    let created = CloudIphoneModel(sessionId: sessionId, syncService: syncService)
    if let previewStatus {
      created.seedPreview(previewStatus)
      self.reads = false
    } else {
      if let initialStatus { created.seedInitial(initialStatus) }
      self.reads = true
    }
    _model = StateObject(wrappedValue: created)
    _control = StateObject(wrappedValue: CloudIphoneControl(sessionId: sessionId, syncService: syncService))
  }
  #else
  init(
    laneId: String,
    sessionId: String,
    initialStatus: CloudIphoneStatus?,
    presentation: LiveStagePresentation = .fullScreen,
    chromeInsets: EdgeInsets? = nil,
    syncService: SyncService
  ) {
    self.laneId = laneId
    self.sessionId = sessionId
    self.initialStatus = initialStatus
    self.presentation = presentation
    self.chromeInsets = chromeInsets
    self.syncService = syncService
    let created = CloudIphoneModel(sessionId: sessionId, syncService: syncService)
    if let initialStatus { created.seedInitial(initialStatus) }
    self.reads = true
    _model = StateObject(wrappedValue: created)
    _control = StateObject(wrappedValue: CloudIphoneControl(sessionId: sessionId, syncService: syncService))
  }
  #endif

  private var pollKey: String { "\(scenePhase == .active)-\(pollGeneration)" }
  private var status: CloudIphoneStatus? { model.status }
  private var devicePoints: CGSize { cloudIphonePointSize(status?.phone?.device) }
  private var drawnAspect: CGFloat {
    guard devicePoints.height > 0 else { return 402.0 / 874.0 }
    return devicePoints.width / devicePoints.height
  }
  private var controlling: Bool { control.mode == .controlling }
  /// The phone's page is on the stage, not a card about it.
  private var showsPhone: Bool { status?.isReady == true && !model.viaAccount }

  /// Why the picture takes no touches yet, or nil when it can.
  private var controlBlocker: String? {
    #if DEBUG
    if previewStatus != nil { return nil }
    #endif
    guard showsPhone, model.link != nil, model.linkError == nil else {
      return "Control turns on once the picture is live."
    }
    return nil
  }

  private var hold: DeviceToolHold {
    DeviceToolHold(platform: .apple, sessionId: sessionId, laneId: laneId, store: holds, syncService: syncService)
  }

  /// The hold-to-control, tap-for-orb-menu rules and the passing hint, shared
  /// with the simulator's and the emulator's viewers.
  private var stageTouch: LiveStageTouch {
    LiveStageTouch(
      hint: $hint,
      holdLocation: $holdLocation,
      holdProgress: $holdProgress,
      touchMarks: $touchMarks,
      menuOpen: $menuOpen,
      tracker: tracker,
      model: control
    )
  }

  private var words: CloudBalanceWords { CloudBalanceWords(accountStore.account) }
  private var minutesLeft: CloudIphoneStatus.Minutes? {
    cloudPhoneMinutesShown(status?.minutes, account: accountStore.account)
  }

  private var phonePriceNow: (short: String, reason: String?)? {
    guard let adWords = CloudAdPriceWords(accountStore.account), let price = adWords.pricing.phone,
          price.phoneId == nil || price.phoneId == status?.phone?.id else { return nil }
    let shown = CloudShownPrice(phone: price)
    return (adWords.compactPriceNow(shown), adWords.phoneReasonLine(shown))
  }

  private var phoneRatePair: String? {
    guard let adWords = CloudAdPriceWords(accountStore.account), let phone = accountStore.account?.catalog?.phone else { return nil }
    return adWords.rate(CloudRatePair(fullMilli: phone.milliPerMinute, adMilli: phone.adMilliPerMinute), unit: .minute)
  }

  var body: some View {
    controlModifiers(lifecycleModifiers(viewerBody))
  }

  private var viewerBody: some View {
    GeometryReader { proxy in
      let insets = chromeInsets ?? proxy.safeAreaInsets
      ZStack(alignment: .topLeading) {
        LiveStageBackdrop(presentation: presentation)
        stageContent(size: proxy.size)
          .frame(width: proxy.size.width, height: proxy.size.height)

        // Idle countdown warning & toast/hints at bottom of stage.
        VStack(spacing: 8) {
          Spacer(minLength: 0)
          if status?.isReady == true, !model.viaAccount {
            idleCountdownOverlay
          }
          if let hint, !menuOpen {
            LiveStageHintChip(text: hint)
          }
        }
        .padding(.bottom, insets.bottom + 20)
        .frame(width: proxy.size.width, height: proxy.size.height)

        LiveStageMenuButton(
          container: proxy.size,
          insets: insets,
          storageKey: LiveStageButtonSpot.storageKey(presentation: presentation, size: proxy.size),
          symbolName: controlling ? "hand.point.up.left.fill" : "ellipsis",
          alert: controlling,
          badge: hold.isWaiting,
          defaultY: presentation.isPane ? 0.88 : 0.14,
          pictureAspect: showsPhone ? drawnAspect : nil,
          pictureGap: presentation.pictureGap,
          isOpen: $menuOpen
        ) {
          menuPanel
        }
        .frame(width: proxy.size.width, height: proxy.size.height)
      }
      .frame(width: proxy.size.width, height: proxy.size.height)
      .animation(.easeOut(duration: 0.18), value: hint)
    }
    .ignoresSafeArea(.container, edges: presentation.isPane ? .vertical : .all)
    .environment(\.colorScheme, .dark)
    .statusBarHidden(hidesStatusBar || presentation.isFullScreen)
    .liveStageReportsAspect(drawnAspect)
    // While controlling, a swipe up from the bottom edge reaches the phone on
    // the stage, not this app.
    .defersSystemGestures(on: controlling ? .all : [])
    .persistentSystemOverlays(presentation.isFullScreen && (controlling || !menuOpen) ? .hidden : .automatic)
    .adeToast($model.toast)
    .sheet(isPresented: $cloudInspectorPresented) {
      CloudPaneSheet(syncService: syncService)
        .presentationDetents([.large])
        .presentationDragIndicator(.visible)
    }
  }

  /// What is read while the viewer is up: the phone, its price, and whether an
  /// agent waits for it.
  private func lifecycleModifiers<Content: View>(_ content: Content) -> some View {
    content
      .task(id: pollKey) {
        guard reads, scenePhase == .active else { return }
        await model.run()
      }
      .task(id: priceReadKey) {
        guard reads, let phoneId = status?.phone?.id,
              accountStore.account?.pricing?.phone?.phoneId != phoneId || status?.isReady == true,
              let client = await syncService.cloudServerClient(),
              let owner = AccountService.shared.currentPairingAuthorization else { return }
        if accountStore.account != nil {
          _ = await accountStore.readAccountForPage(client)
        } else {
          await accountStore.refresh(client: client, owner: owner)
        }
      }
      .task(id: scenePhase == .active) {
        guard reads, scenePhase == .active else { return }
        // An agent can begin to wait for the person at any time.
        while !Task.isCancelled {
          await hold.refresh()
          try? await Task.sleep(for: .seconds(10))
        }
      }
  }

  /// When Control ends by itself, and what it changes around the picture.
  private func controlModifiers<Content: View>(_ content: Content) -> some View {
    content
      .task(id: controlling) {
        while controlling, !Task.isCancelled {
          try? await Task.sleep(for: .seconds(15))
          guard !Task.isCancelled else { return }
          if control.endIfIdle(lastTouch: liveStore.personAt) {
            stageTouch.flashHint("Control ended after 5 idle minutes.", haptic: .warning)
          }
        }
      }
      .onChange(of: controlBlocker, initial: true) { _, blocker in
        control.controlBlocker = blocker
        // The phone stopped, or its page is gone: the next touch has nowhere to go.
        if blocker != nil { control.endControl() }
      }
      .onChange(of: control.mode) { _, mode in
        if mode == .watching {
          tracker.resetHold()
          holdLocation = nil
          holdProgress = 0
        }
      }
      .onChange(of: scenePhase) { _, phase in
        if phase != .active { cancelHold() }
        if phase == .background { control.endControl() }
      }
      .onChange(of: focusedPane) { _, focused in
        guard !focused else { return }
        cancelHold()
        control.endControl()
      }
      .onChange(of: hold.isWaiting, initial: true) { _, waiting in
        guard waiting else { return }
        stageTouch.flashHint(hold.reason.map { "The agent needs you: \($0)" } ?? "The agent needs you.", haptic: .warning, seconds: 4)
      }
      // The screen stays awake while the phone has it: full screen, or while
      // controlling.
      .onChange(of: status?.isReady == true && (presentation.isFullScreen || controlling), initial: true) { _, awake in
        UIApplication.shared.isIdleTimerDisabled = awake
      }
      .onDisappear {
        cancelHold()
        control.endControl()
        UIApplication.shared.isIdleTimerDisabled = false
      }
  }

  private var priceReadKey: String {
    let phoneId = status?.phone?.id ?? ""
    return status?.isReady == true ? "\(phoneId)-\(model.statusReads)" : phoneId
  }

  // MARK: - Stage Content

  @ViewBuilder
  private func stageContent(size: CGSize) -> some View {
    if let status, model.viaAccount, status.isReady || status.isStarting {
      strandedCard(status)
    } else if !model.supported {
      stageCard(title: "\(Brand.cloudName) iPhone unavailable", message: CloudIphoneModel.unsupportedLine)
    } else if let status {
      if !status.isOn {
        stageCard(title: "Not available", message: cloudIphoneAccessFallback(status.access))
      } else if status.isReady {
        readyPicture(size: size, status: status)
      } else if status.isStarting || model.starting {
        startingCard(status)
      } else {
        offCard(status)
      }
    } else if let error = model.loadError {
      stageCard(title: "Couldn't load \(Brand.cloudName) iPhone", message: error, actionTitle: "Try again", action: retry)
    } else {
      VStack(spacing: 12) {
        ProgressView().tint(.white)
        Text("Loading \(Brand.cloudName) iPhone…")
          .font(.footnote)
          .foregroundStyle(.white.opacity(0.75))
      }
    }
  }

  private func readyPicture(size: CGSize, status: CloudIphoneStatus) -> some View {
    let stage = CGRect(origin: .zero, size: size).insetBy(dx: presentation.pictureGap, dy: presentation.pictureGap)
    let fitted = LiveStageFit.rect(aspect: drawnAspect, in: stage.size)
    let radius = presentation.cornerRadius(for: fitted.size)

    return ZStack {
      Color.black
      #if DEBUG
      if previewStatus != nil {
        AppleViewerPreviewPicture()
      } else {
        page
      }
      #else
      page
      #endif
    }
    .frame(width: fitted.width, height: fitted.height)
    .clipShape(RoundedRectangle(cornerRadius: radius, style: .continuous))
    .overlay {
      if controlling, presentation.isPane {
        RoundedRectangle(cornerRadius: radius, style: .continuous)
          .strokeBorder(ADEColor.warning.opacity(0.85), lineWidth: 2)
          .allowsHitTesting(false)
      }
    }
    .position(x: stage.minX + fitted.midX, y: stage.minY + fitted.midY)
    .frame(width: size.width, height: size.height)
    .contentShape(Rectangle())
    .gesture(watchingGesture, isEnabled: !controlling)
    .overlay {
      if let holdLocation {
        LiveStageHoldRing(progress: holdProgress)
          .position(holdLocation)
          .transition(.scale(scale: 0.6).combined(with: .opacity))
          .allowsHitTesting(false)
      }
    }
    .accessibilityElement(children: .contain)
    .accessibilityLabel("\(cloudIphoneDeviceName(status.phone?.device)) cloud screen")
    .accessibilityHint(controlling ? "" : (menuOpen ? "Double-tap to close stream controls." : "Double-tap to open stream controls."))
    .accessibilityAction { if !controlling { menuOpen.toggle() } }
    .accessibilityAction(named: "Take over") { takeOver() }
    .accessibilityIdentifier("LiveStage.CloudIphone.Screen")
  }

  /// The phone's own page. It takes touches only while the person controls.
  @ViewBuilder
  private var page: some View {
    if let link = model.link, let url = cloudIphoneViewURL(link.url), model.linkError == nil {
      NoMacViewerWebView(
        url: url,
        interactive: controlling,
        allowsNavigation: cloudIphoneAllowsNavigation,
        onLoadError: { model.pageFailed($0) },
        onInteraction: { liveStore.notePersonInteraction() }
      )
      .allowsHitTesting(controlling)
    } else if let error = model.linkError, !model.linkLoading {
      linkErrorView(error)
    } else {
      ProgressView().tint(.white)
    }
  }

  /// While watching: a tap opens the menu, a hold takes control. While
  /// controlling the page has every touch.
  private var watchingGesture: some Gesture {
    DragGesture(minimumDistance: 0, coordinateSpace: .local)
      .onChanged { value in
        if !tracker.holdFired { stageTouch.watchingChanged(value) }
      }
      .onEnded { value in
        if !stageTouch.liftAfterHold() { stageTouch.watchingEnded(value) }
      }
  }

  private func cancelHold() {
    tracker.resetHold()
    holdLocation = nil
    holdProgress = 0
  }

  private func linkErrorView(_ error: String) -> some View {
    VStack(spacing: 12) {
      Text(error)
        .font(.footnote)
        .foregroundStyle(.white.opacity(0.85))
        .multilineTextAlignment(.center)
      Button("Try again", action: retry)
        .font(.footnote.weight(.semibold))
        .foregroundStyle(.white)
        .padding(.horizontal, 16)
        .padding(.vertical, 8)
        .background(Color.white.opacity(0.18), in: Capsule())
        .buttonStyle(.plain)
    }
    .padding(24)
  }

  // MARK: - Idle Countdown Banner (PR #3146 per-provider idleSeconds)

  @ViewBuilder
  private var idleCountdownOverlay: some View {
    if let stopAt = liveStore.idleStopDate(for: status) {
      TimelineView(.periodic(from: .now, by: 1)) { ctx in
        let remaining = stopAt.timeIntervalSince(ctx.date)
        if remaining > 0, remaining <= 90 {
          let sec = Int(remaining.rounded())
          let label = String(format: "%d:%02d", sec / 60, sec % 60)
          HStack(spacing: 10) {
            Image(systemName: "timer")
              .font(.caption.weight(.semibold))
              .foregroundStyle(ADEColor.warning)
            Text("Stops in \(label) if idle")
              .font(.caption.weight(.semibold).monospacedDigit())
              .foregroundStyle(.white)
            if syncService.supportsCloudIphoneKeepAlive(sessionId: sessionId) {
              Button {
                keepOn()
              } label: {
                Text(keepingAlive ? "Keeping…" : "Keep on")
                  .font(.caption.weight(.bold))
                  .foregroundStyle(.black)
                  .padding(.horizontal, 10)
                  .padding(.vertical, 4)
                  .background(ADEColor.warning, in: Capsule())
              }
              .buttonStyle(.plain)
              .disabled(keepingAlive)
              .accessibilityIdentifier("CloudIphone.KeepOnChip")
            }
          }
          .padding(.horizontal, 14)
          .padding(.vertical, 8)
          .background(Color(white: 0.14).opacity(0.92), in: Capsule())
          .overlay(Capsule().strokeBorder(ADEColor.warning.opacity(0.45), lineWidth: 1))
          .transition(.opacity)
        }
      }
    }
  }

  // MARK: - Non-ready cards (dark glass on LiveStage)

  private func startingCard(_ status: CloudIphoneStatus) -> some View {
    VStack(spacing: 12) {
      ProgressView().tint(.white)
      Text(cloudIphoneStartingLine(status))
        .font(.subheadline.weight(.semibold))
        .foregroundStyle(.white)
        .multilineTextAlignment(.center)
      Text("The chat's agents can use it as soon as it's ready.")
        .font(.caption)
        .foregroundStyle(.white.opacity(0.68))
        .multilineTextAlignment(.center)
    }
    .padding(22)
    .background(Color.white.opacity(0.08), in: RoundedRectangle(cornerRadius: 20, style: .continuous))
    .overlay(RoundedRectangle(cornerRadius: 20, style: .continuous).strokeBorder(Color.white.opacity(0.14), lineWidth: 1))
    .padding(.horizontal, 28)
  }

  private func offCard(_ status: CloudIphoneStatus) -> some View {
    ScrollView {
      VStack(alignment: .leading, spacing: 14) {
        HStack(spacing: 8) {
          Image(systemName: "iphone.gen3")
            .font(.headline)
            .foregroundStyle(ADEColor.accent)
          Text("\(Brand.cloudName) iPhone")
            .font(.headline)
            .foregroundStyle(.white)
          Spacer()
          if let minutes = minutesLeft {
            let left = words.phoneLeft(minutes)
            Text(left.text)
              .font(.caption.monospacedDigit())
              .foregroundStyle(minutes.left > 0 ? .white.opacity(0.75) : ADEColor.danger)
          }
        }
        if let line = model.endedLine ?? cloudIphoneEndLine(status.phone) {
          Text(line)
            .font(.subheadline)
            .foregroundStyle(.white.opacity(0.78))
        }
        if model.computerQuiet {
          Text(CloudIphoneModel.unreachableLine)
            .font(.caption)
            .foregroundStyle(ADEColor.warning)
        }
        if let err = model.actionError {
          Text(err)
            .font(.caption)
            .foregroundStyle(ADEColor.warning)
        }
        Button {
          ADEHaptics.light()
          Task {
            await model.start()
            pollGeneration += 1
          }
        } label: {
          HStack(spacing: 8) {
            if model.starting {
              ProgressView().tint(.white)
              Text("Starting…")
            } else {
              Image(systemName: "play.fill")
              Text("Start \(Brand.cloudName) iPhone")
            }
          }
          .font(.subheadline.weight(.semibold))
          .foregroundStyle(.white)
          .frame(maxWidth: .infinity)
          .padding(.vertical, 12)
          .background(ADEColor.accent, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
        }
        .buttonStyle(.plain)
        .disabled(model.starting)
        .accessibilityIdentifier("CloudIphone.StartButton")

        Text("\(words.phoneStartNote(device: cloudIphoneDeviceName("iphone"), rate: phoneRatePair)) \(cloudIphoneIdleRule(status.phone))")
          .font(.caption)
          .foregroundStyle(.white.opacity(0.6))

        if let account = accountStore.account, CloudPhoneProviderPicker.shows(account) {
          CloudPhoneProviderPicker(account: account, syncService: syncService)
            .padding(12)
            .background(Color.white.opacity(0.06), in: RoundedRectangle(cornerRadius: 14, style: .continuous))
        }
      }
      .padding(20)
      .background(Color(white: 0.1).opacity(0.92), in: RoundedRectangle(cornerRadius: 22, style: .continuous))
      .overlay(RoundedRectangle(cornerRadius: 22, style: .continuous).strokeBorder(Color.white.opacity(0.14), lineWidth: 1))
      .padding(.horizontal, 24)
      .padding(.vertical, 64)
    }
  }

  private func strandedCard(_ status: CloudIphoneStatus) -> some View {
    VStack(alignment: .leading, spacing: 14) {
      Text("\(Brand.cloudName) iPhone")
        .font(.headline)
        .foregroundStyle(.white)
      Text(model.actionError.map { "Couldn't stop the \(Brand.cloudName) iPhone: \($0)" } ?? CloudIphoneModel.strandedLine)
        .font(.subheadline)
        .foregroundStyle(ADEColor.warning)
      Button {
        ADEHaptics.light()
        Task {
          await model.stop()
          pollGeneration += 1
        }
      } label: {
        Label(model.stopping ? "Stopping…" : "Stop \(Brand.cloudName) iPhone", systemImage: "stop.fill")
          .font(.subheadline.weight(.semibold))
          .foregroundStyle(.white)
          .frame(maxWidth: .infinity)
          .padding(.vertical, 12)
          .background(ADEColor.danger, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
      }
      .buttonStyle(.plain)
      .disabled(model.stopping)
      Text(cloudIphoneIdleRule(status.phone))
        .font(.caption)
        .foregroundStyle(.white.opacity(0.6))
    }
    .padding(20)
    .background(Color(white: 0.1).opacity(0.92), in: RoundedRectangle(cornerRadius: 22, style: .continuous))
    .overlay(RoundedRectangle(cornerRadius: 22, style: .continuous).strokeBorder(ADEColor.warning.opacity(0.35), lineWidth: 1))
    .padding(.horizontal, 24)
  }

  private func stageCard(title: String, message: String, actionTitle: String? = nil, action: (() -> Void)? = nil) -> some View {
    VStack(spacing: 12) {
      Text(title)
        .font(.subheadline.weight(.semibold))
        .foregroundStyle(.white)
      Text(message)
        .font(.caption)
        .foregroundStyle(.white.opacity(0.75))
        .multilineTextAlignment(.center)
      if let actionTitle, let action {
        Button(actionTitle, action: action)
          .font(.caption.weight(.semibold))
          .foregroundStyle(.white)
          .padding(.horizontal, 16)
          .padding(.vertical, 8)
          .background(Color.white.opacity(0.16), in: Capsule())
          .buttonStyle(.plain)
      }
    }
    .padding(22)
    .background(Color(white: 0.1).opacity(0.9), in: RoundedRectangle(cornerRadius: 20, style: .continuous))
    .overlay(RoundedRectangle(cornerRadius: 20, style: .continuous).strokeBorder(Color.white.opacity(0.14), lineWidth: 1))
    .padding(.horizontal, 28)
  }

  // MARK: - Unified Floating Orb Menu

  private var orbStatusTone: LiveStageOrbStatusTone {
    LiveStageDeviceOrbBuilder.statusTone(
      deviceOff: status?.isReady != true,
      starting: false,
      hasAttention: hold.isWaiting,
      controlling: controlling,
      streaming: showsPhone
    )
  }

  /// Nothing while the phone is off or starting: the card on the stage has
  /// Start, next to what it costs.
  private var orbHero: LiveStageOrbHero {
    guard showsPhone else { return .none }
    return LiveStageDeviceOrbBuilder.hero(
      deviceNoun: "iPhone",
      idPrefix: "CloudIphone",
      starting: false,
      deviceOff: false,
      canStart: false,
      startTitle: "",
      offReason: "",
      offersReconnect: model.linkError != nil,
      controlling: controlling,
      heldByAgent: hold.isHeld,
      agentWaiting: hold.isWaiting,
      holdReason: hold.reason,
      controlBlocker: controlBlocker,
      onStart: {},
      onReconnect: retry,
      onStopControl: returnToAgent,
      onTakeOver: takeOver
    )
  }

  private var orbTiles: [LiveStageOrbTile] {
    var tiles: [LiveStageOrbTile] = []
    if showsPhone {
      if syncService.supportsCloudIphoneKeepAlive(sessionId: sessionId) {
        tiles.append(LiveStageOrbTile(
          id: "keepOn",
          title: "Keep on",
          systemImage: "bolt.heart.fill",
          busy: keepingAlive,
          dimmed: model.stopping,
          identifier: "CloudIphone.KeepOn",
          hint: "Keeps it on for another \(cloudIphoneIdleMinutes(status?.phone)) idle minutes.",
          action: keepOn
        ))
      }
      tiles.append(LiveStageOrbTile(
        id: "screenshot",
        title: "Screenshot",
        systemImage: "camera",
        busy: model.screenshotting,
        dimmed: model.stopping,
        hint: "Saves the screen to Proof."
      ) {
        Task { await model.screenshot() }
      })
    }
    tiles.append(LiveStageOrbTile(
      id: "status",
      title: "Status",
      systemImage: "cloud.fill",
      identifier: "CloudIphone.OpenInspector"
    ) {
      cloudInspectorPresented = true
    })
    return tiles
  }

  private var menuPanel: some View {
    let canStop = status?.isReady == true || status?.isStarting == true
    let canReturn = !controlling && hold.isHeld
    return LiveStageOrbMenu(
      title: cloudIphoneDeviceName(status?.phone?.device),
      subtitle: headerDetail,
      statusTone: orbStatusTone,
      hero: orbHero,
      statusHint: hint,
      placementContext: stageContext,
      tiles: orbTiles,
      showsMore: canStop || canReturn,
      closeID: "CloudIphone.Close",
      onDismiss: { menuOpen = false },
      onClose: { stageClose?() }
    ) {
      LiveStageSourceSwitcherRow(
        kind: .ios,
        sessionId: sessionId,
        laneId: laneId,
        currentLabel: "\(Brand.cloudName) iPhone",
        isAgentActive: isAgentDrivingPhone,
        orbStyle: true,
        onMenuDismiss: { menuOpen = false }
      )
    } more: {
      if canReturn {
        Button("Return to agent", systemImage: "arrow.uturn.backward") {
          menuOpen = false
          returnToAgent()
        }
        .accessibilityIdentifier("LiveStage.HoldReturnToAgent")
      }
      if canStop {
        Button(model.stopping ? "Stopping…" : "Stop \(Brand.cloudName) iPhone", systemImage: "stop.fill", role: .destructive) {
          menuOpen = false
          Task {
            await model.stop()
            pollGeneration += 1
          }
        }
        .disabled(model.stopping)
        .accessibilityIdentifier("CloudIphone.Stop")
      }
    }
  }

  /// True when an agent in this chat is actively driving the Cloud iPhone (so
  /// picking another source asks the agent instead of switching mid-turn).
  private var isAgentDrivingPhone: Bool {
    if WorkChatToolHoldsStore.shared.hold(sessionId: sessionId, kind: "ios")?.isWaiting == true {
      return true
    }
    guard status?.isReady == true else { return false }
    if LiveStage.shared.session?.sourceContext?.isAgentTurnActive == true {
      return true
    }
    if status?.chatSessionId == sessionId, let lastMs = status?.lastActivityAt, lastMs > 0 {
      let ageSec = Date().timeIntervalSince1970 - (lastMs / 1000.0)
      if ageSec >= 0 && ageSec < 25 { return true }
    }
    return false
  }

  private var headerDetail: String {
    var parts: [String] = []
    if status?.isReady == true {
      parts.append(controlling ? "Controlling" : (hold.isWaiting ? "Agent waiting" : "Watching"))
    } else if status?.isStarting == true || model.starting {
      parts.append("Starting…")
    } else {
      parts.append("Off")
    }
    if let price = phonePriceNow?.short {
      parts.append(price)
    } else if let minutes = minutesLeft {
      parts.append(words.phoneLeft(minutes).text)
    }
    parts.append("\(cloudIphoneIdleMinutes(status?.phone))m idle")
    return parts.joined(separator: " · ")
  }

  // MARK: - Actions

  private func takeOver() {
    let hold = hold
    guard hold.isWaiting else {
      stageTouch.takeControl()
      return
    }
    // The agent waits for this: its claim ends first, then control can begin.
    Task {
      guard await hold.takeOver() else {
        stageTouch.flashHint(holds.lastError ?? "The agent still has the phone. Try again.", haptic: .warning)
        return
      }
      stageTouch.takeControl()
    }
  }

  private func returnToAgent() {
    control.endControl()
    hold.handBack()
  }

  private func keepOn() {
    guard !keepingAlive else { return }
    keepingAlive = true
    ADEHaptics.light()
    Task {
      defer { keepingAlive = false }
      let ok = await model.keepAlive()
      if ok {
        liveStore.notePersonInteraction()
        stageTouch.flashHint("Kept on for another \(cloudIphoneIdleMinutes(status?.phone)) minutes", haptic: nil)
      } else {
        stageTouch.flashHint("The phone already stopped.", haptic: .warning)
      }
    }
  }

  private func retry() {
    model.prepareToRetry()
    pollGeneration += 1
  }
}
