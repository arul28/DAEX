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
/// `cloudPhoneLive.ts`). Tracks `personAt` driving state and provider-aware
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
  /// True when the person interacted within the last 12 s.
  var isPersonDriving: Bool {
    guard let personAt else { return false }
    return Date().timeIntervalSince(personAt) < 12
  }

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

// MARK: - LiveStage Cloud iPhone Viewer

/// Edge-to-edge DAEX Cloud iPhone viewer hosted directly on `LiveStage`
/// (full-screen on iPhone, beside/above/fullScreen on iPad & foldable Duo —
/// zero reconnects on fold, rotation, or placement changes).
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
  @ObservedObject private var accountStore = AccountCloudStore.shared
  @ObservedObject private var liveStore = CloudIphoneLiveStore.shared
  @ObservedObject private var turns = LiveStageTurns.shared
  @Environment(\.scenePhase) private var scenePhase
  @Environment(\.liveStageClose) private var stageClose
  @Environment(\.liveStageContext) private var stageContext
  @Environment(\.duoLayout) private var duo
  @Environment(\.liveStageHidesStatusBar) private var hidesStatusBar

  @State private var menuOpen = false
  @State private var pollGeneration = 0
  @State private var hint: String?
  @State private var hintTask: Task<Void, Never>?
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
  }
  #endif

  private var pollKey: String { "\(scenePhase == .active)-\(pollGeneration)" }
  private var turnKey: String { LiveStageTurns.key("cloudIphone", context: stageContext, layout: duo) }
  private var turned: Bool { turns.isTurned(turnKey) }
  private var status: CloudIphoneStatus? { model.status }
  private var devicePoints: CGSize { cloudIphonePointSize(status?.phone?.device) }
  private var baseAspect: CGFloat {
    guard devicePoints.height > 0 else { return 402.0 / 874.0 }
    return devicePoints.width / devicePoints.height
  }
  private var drawnAspect: CGFloat { turned ? (1.0 / baseAspect) : baseAspect }
  private var words: CloudBalanceWords { CloudBalanceWords(accountStore.account) }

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
    GeometryReader { proxy in
      let insets = chromeInsets ?? proxy.safeAreaInsets
      let hintBesideButton = LiveStageButtonSpot.besidePicture(
        container: proxy.size,
        insets: insets,
        aspect: drawnAspect,
        gap: presentation.pictureGap
      ) != nil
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
          if let hint, !hintBesideButton {
            LiveStageHintChip(text: hint)
          }
        }
        .padding(.bottom, insets.bottom + 20)
        .frame(width: proxy.size.width, height: proxy.size.height)

        LiveStageMenuButton(
          container: proxy.size,
          insets: insets,
          storageKey: LiveStageButtonSpot.storageKey(presentation: presentation, size: proxy.size),
          symbolName: liveStore.isPersonDriving ? "hand.point.up.left.fill" : "ellipsis",
          alert: liveStore.isPersonDriving,
          pictureAspect: drawnAspect,
          pictureGap: presentation.pictureGap,
          note: hintBesideButton ? hint : nil,
          isOpen: $menuOpen
        ) {
          menuPanel
        }
        .frame(width: proxy.size.width, height: proxy.size.height)

        if menuOpen {
          VStack {
            LiveStageTopSourcePill(
              kind: .ios,
              sessionId: sessionId,
              laneId: laneId,
              title: "\(cloudIphoneDeviceName(status?.phone?.device)) · \(Brand.cloudName)",
              isAgentActive: isAgentDrivingPhone,
              onBeforePick: { menuOpen = false }
            )
            .padding(.top, insets.top + 10)
            Spacer(minLength: 0)
          }
          .frame(width: proxy.size.width, height: proxy.size.height)
          .transition(.opacity)
        }
      }
      .frame(width: proxy.size.width, height: proxy.size.height)
      .animation(.easeOut(duration: 0.18), value: hint)
    }
    .ignoresSafeArea(.container, edges: presentation.isPane ? .vertical : .all)
    .environment(\.colorScheme, .dark)
    .statusBarHidden(hidesStatusBar || presentation.isFullScreen)
    .liveStageReportsAspect(drawnAspect)
    .adeToast($model.toast)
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
    .onAppear {
      if status?.isReady == true {
        UIApplication.shared.isIdleTimerDisabled = presentation.isFullScreen
      }
    }
    .onChange(of: status?.isReady) { _, ready in
      UIApplication.shared.isIdleTimerDisabled = (ready == true) && presentation.isFullScreen
    }
    .onDisappear {
      hintTask?.cancel()
      UIApplication.shared.isIdleTimerDisabled = false
    }
    .sheet(isPresented: $cloudInspectorPresented) {
      CloudPaneSheet(syncService: syncService)
        .presentationDetents([.large])
        .presentationDragIndicator(.visible)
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
    let gap = presentation.pictureGap
    let container = CGSize(width: max(1, size.width - gap * 2), height: max(1, size.height - gap * 2))
    let fitted = LiveStageFit.rect(aspect: drawnAspect, in: container)
    let innerSize = turned ? CGSize(width: fitted.height, height: fitted.width) : fitted.size
    let radius = presentation.cornerRadius(for: fitted.size)

    return ZStack {
      Color.black
      #if DEBUG
      if previewStatus != nil {
        AppleViewerPreviewPicture()
      } else if let link = model.link, let url = cloudIphoneViewURL(link.url), model.linkError == nil {
        NoMacViewerWebView(
          url: url,
          interactive: true,
          allowsNavigation: cloudIphoneAllowsNavigation,
          onLoadError: { model.pageFailed($0) },
          onInteraction: { liveStore.notePersonInteraction() }
        )
      } else if model.linkLoading {
        ProgressView().tint(.white)
      } else if let error = model.linkError {
        linkErrorView(error)
      } else {
        ProgressView().tint(.white)
      }
      #else
      if let link = model.link, let url = cloudIphoneViewURL(link.url), model.linkError == nil {
        NoMacViewerWebView(
          url: url,
          interactive: true,
          allowsNavigation: cloudIphoneAllowsNavigation,
          onLoadError: { model.pageFailed($0) },
          onInteraction: { liveStore.notePersonInteraction() }
        )
      } else if model.linkLoading {
        ProgressView().tint(.white)
      } else if let error = model.linkError {
        linkErrorView(error)
      } else {
        ProgressView().tint(.white)
      }
      #endif
    }
    .frame(width: innerSize.width, height: innerSize.height)
    .clipShape(RoundedRectangle(cornerRadius: radius, style: .continuous))
    .rotationEffect(.degrees(turned ? 90 : 0))
    .frame(width: fitted.width, height: fitted.height)
    .position(x: gap + fitted.midX, y: gap + fitted.midY)
    .frame(width: size.width, height: size.height)
    .accessibilityElement(children: .contain)
    .accessibilityLabel("\(cloudIphoneDeviceName(status.phone?.device)) cloud screen")
    .accessibilityIdentifier("LiveStage.CloudIphone.Screen")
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
          if let minutes = status.minutes {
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

  // MARK: - Floating Pill Menu

  private var menuPanel: some View {
    LiveStageMenuPanel {
      LiveStageMenuHeader(
        title: cloudIphoneDeviceName(status?.phone?.device),
        detail: headerDetail
      )

      LiveStageSourceSwitcherRow(
        kind: .ios,
        sessionId: sessionId,
        laneId: laneId,
        currentLabel: "\(Brand.cloudName) iPhone",
        isAgentActive: isAgentDrivingPhone,
        onMenuDismiss: { menuOpen = false }
      )

      LiveStageHoldMenuRow(
        holdKind: "ios",
        sessionId: sessionId,
        laneId: laneId,
        onActionDone: { menuOpen = false }
      )

      if status?.isReady == true, !model.viaAccount {
        if syncService.supportsCloudIphoneKeepAlive(sessionId: sessionId) {
          LiveStageMenuRow(
            title: keepingAlive ? "Keeping on…" : "Keep on",
            systemImage: "bolt.heart.fill",
            detail: "\(cloudIphoneIdleMinutes(status?.phone))m idle",
            tint: ADEColor.warning,
            disabled: keepingAlive || model.stopping
          ) {
            keepOn()
            menuOpen = false
          }
          .accessibilityIdentifier("CloudIphone.KeepOn")
        }

        HStack(spacing: 6) {
          LiveStageMenuTile(
            title: model.screenshotting ? "Saving…" : "Screenshot",
            systemImage: "camera",
            disabled: model.screenshotting || model.stopping
          ) {
            menuOpen = false
            Task { await model.screenshot() }
          }
          LiveStageMenuTile(
            title: turned ? "Upright" : "Turn",
            systemImage: turned ? "rotate.left" : "rotate.right"
          ) {
            withAnimation(.spring(response: 0.34, dampingFraction: 0.82)) {
              turns.toggle(turnKey)
            }
          }
          LiveStageMenuTile(
            title: "Status",
            systemImage: "cloud.fill"
          ) {
            menuOpen = false
            cloudInspectorPresented = true
          }
          .accessibilityIdentifier("CloudIphone.OpenInspector")
        }
        .padding(.vertical, 2)
      } else {
        LiveStageMenuRow(
          title: "\(Brand.cloudName) status",
          systemImage: "cloud.fill"
        ) {
          menuOpen = false
          cloudInspectorPresented = true
        }
        .accessibilityIdentifier("CloudIphone.OpenInspector")
      }

      if stageClose != nil, stageContext.choices.count > 1 {
        LiveStagePlacementMenu(context: stageContext) { menuOpen = false }
      }

      if status?.isReady == true || status?.isStarting == true {
        LiveStageMenuRow(
          title: model.stopping ? "Stopping…" : "Stop phone",
          systemImage: "stop.fill",
          tint: ADEColor.danger,
          disabled: model.stopping
        ) {
          menuOpen = false
          Task {
            await model.stop()
            pollGeneration += 1
          }
        }
        .accessibilityIdentifier("CloudIphone.Stop")
      }

      Divider()
        .overlay(Color.white.opacity(0.1))
        .padding(.vertical, 2)

      LiveStageMenuRow(title: "Close", systemImage: "xmark") {
        menuOpen = false
        stageClose?()
      }
      .accessibilityIdentifier("CloudIphone.Close")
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
      parts.append(liveStore.isPersonDriving ? "You're driving" : "Live")
    } else if status?.isStarting == true || model.starting {
      parts.append("Starting…")
    } else {
      parts.append("Off")
    }
    if let price = phonePriceNow?.short {
      parts.append(price)
    } else if let minutes = status?.minutes {
      parts.append(words.phoneLeft(minutes).text)
    }
    parts.append("\(cloudIphoneIdleMinutes(status?.phone))m idle")
    return parts.joined(separator: " · ")
  }

  // MARK: - Actions

  private func keepOn() {
    guard !keepingAlive else { return }
    keepingAlive = true
    ADEHaptics.light()
    Task {
      defer { keepingAlive = false }
      let ok = await model.keepAlive()
      if ok {
        liveStore.notePersonInteraction()
        flashHint("Kept on for another \(cloudIphoneIdleMinutes(status?.phone)) minutes")
      } else {
        flashHint("The phone already stopped.")
      }
    }
  }

  private func retry() {
    model.prepareToRetry()
    pollGeneration += 1
  }

  private func flashHint(_ text: String) {
    hintTask?.cancel()
    withAnimation(.easeOut(duration: 0.18)) { hint = text }
    hintTask = Task { @MainActor in
      try? await Task.sleep(for: .seconds(2.4))
      guard !Task.isCancelled else { return }
      withAnimation(.easeOut(duration: 0.2)) { hint = nil }
    }
  }
}
