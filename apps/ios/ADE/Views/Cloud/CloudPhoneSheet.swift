import Foundation
import SwiftUI
import UIKit
import os

private let cloudIphoneLog = Logger(subsystem: "com.ade.ios", category: "cloud-iphone")

// The ADE Cloud iPhone on the phone: the iOS Simulator ADE runs at NoMac for
// the account, opened from the chat's Tools menu. The chat's machine brokers
// every command (`cloudPhone.*`); the live picture is NoMac's own page in a
// web view that can go nowhere else.

/// The sheet: credits left, start, stop, a screenshot, and the
/// phone itself once it is ready.
struct CloudIphoneSheet: View {
  @StateObject private var model: CloudIphoneModel
  /// The account as the account server last answered it: its credits rate
  /// and a tester's provider pick.
  @ObservedObject private var accountStore = AccountCloudStore.shared
  @Environment(\.dismiss) private var dismiss
  @Environment(\.scenePhase) private var scenePhase
  @Environment(\.dynamicTypeSize) private var dynamicTypeSize
  /// Bumped by Try again, and after Start or Stop, to restart the read loop.
  @State private var pollGeneration = 0

  /// Reads the account again when a phone starts, for its price now.
  private let syncService: SyncService
  /// Reads the phone and the account; off only for a DEBUG preview's seeded model.
  private let reads: Bool

  init(sessionId: String, syncService: SyncService) {
    self.syncService = syncService
    self.reads = true
    _model = StateObject(wrappedValue: CloudIphoneModel(sessionId: sessionId, syncService: syncService))
  }

  #if DEBUG
  /// A DEBUG preview's sheet over a model it seeded (`CloudIphoneModel.seedPreview`): nothing is read.
  init(previewModel: CloudIphoneModel, syncService: SyncService) {
    self.syncService = syncService
    self.reads = false
    _model = StateObject(wrappedValue: previewModel)
  }
  #endif

  var body: some View {
    NavigationStack {
      content
        .adeScreenBackground()
        .navigationTitle("\(Brand.cloudName) iPhone")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
          ToolbarItem(placement: .topBarTrailing) {
            Button(role: .close) { dismiss() }
              .accessibilityLabel("Close")
          }
        }
    }
    .task(id: pollKey) {
      guard reads, scenePhase == .active else { return }
      await model.run()
    }
    .task(id: priceReadKey) {
      // The header's price and its reason come from the account. Read it when
      // this phone is new to the account read, and again with each status read
      // (every 30 s) while the phone is ready: a message can move it to the price
      // with ads, or the end of its ad time back to the full price.
      guard reads, let phoneId = model.status?.phone?.id,
            accountStore.account?.pricing?.phone?.phoneId != phoneId || model.status?.isReady == true,
            let client = await syncService.cloudServerClient(),
            let owner = AccountService.shared.currentPairingAuthorization else { return }
      // Refresh only the conditional `/cloud/account` pricing read (304 when
      // unchanged) rather than re-fetching access and lanes-without-computer
      // every 30 s while the Cloud iPhone is live.
      if accountStore.account != nil {
        _ = await accountStore.readAccountForPage(client)
      } else {
        await accountStore.refresh(client: client, owner: owner)
      }
    }
    .adeToast($model.toast)
  }

  /// Read while the sheet is up and the app is in front: a phone that starts
  /// keeps its progress moving, and one that is off notices access changes.
  private var pollKey: String { "\(scenePhase == .active)-\(pollGeneration)" }

  /// The phone, and while it is ready each status read, so the price follows it.
  private var priceReadKey: String {
    let phoneId = model.status?.phone?.id ?? ""
    return model.status?.isReady == true ? "\(phoneId)-\(model.statusReads)" : phoneId
  }

  private var words: CloudBalanceWords { CloudBalanceWords(accountStore.account) }
  private var minutesLeft: CloudIphoneStatus.Minutes? {
    cloudPhoneMinutesShown(model.status?.minutes, account: accountStore.account)
  }

  /// Pricing v3: the iPhone's two prices from the catalog, or nil (today's one rate).
  private var phoneRatePair: String? {
    guard let adWords = CloudAdPriceWords(accountStore.account), let phone = accountStore.account?.catalog?.phone else { return nil }
    return adWords.rate(CloudRatePair(fullMilli: phone.milliPerMinute, adMilli: phone.adMilliPerMinute), unit: .minute)
  }

  /// Pricing v3: what the live iPhone costs now, short ("4/min with ads"), and why it has the full price.
  private var phonePriceNow: (short: String, reason: String?)? {
    guard let adWords = CloudAdPriceWords(accountStore.account), let price = adWords.pricing.phone,
          price.phoneId == nil || price.phoneId == model.status?.phone?.id else { return nil }
    let shown = CloudShownPrice(phone: price)
    return (adWords.compactPriceNow(shown), adWords.phoneReasonLine(shown))
  }

  @ViewBuilder
  private var content: some View {
    if let status = model.status, model.viaAccount, status.isReady || status.isStarting {
      unreachableContent(status)
    } else if !model.supported {
      noticeContent(CloudIphoneModel.unsupportedLine)
    } else if let status = model.status {
      if !status.isOn {
        accessContent(status)
      } else if status.isReady {
        readyContent(status)
      } else if status.isStarting || model.starting || status.isBuildingBeforePhone {
        startingContent(status)
      } else {
        offContent(status)
      }
    } else if let message = model.loadError {
      failedContent(message)
    } else {
      ProgressView("Loading the \(Brand.cloudName) iPhone…")
        .font(.system(size: 13))
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }
  }

  // MARK: - Not on this account

  private func accessContent(_ status: CloudIphoneStatus) -> some View {
    ScrollView {
      VStack(alignment: .leading, spacing: 14) {
        VStack(alignment: .leading, spacing: 10) {
          // Never "coming soon": a person without access sees only that it isn't available.
          ADEKitTag(text: "Not available")
          Text(cloudIphoneAccessFallback(status.access))
            .font(.system(size: 13.5))
            .foregroundStyle(ADEColor.textSecondary)
            .fixedSize(horizontal: false, vertical: true)
        }
        .adeKitCard()
        Spacer(minLength: 0)
      }
      .padding(16)
    }
  }

  // MARK: - Starting

  private func startingContent(_ status: CloudIphoneStatus) -> some View {
    CloudIphoneBootView(status: status)
  }

  // MARK: - Off

  private func offContent(_ status: CloudIphoneStatus) -> some View {
    ScrollView {
      VStack(alignment: .leading, spacing: 14) {
        header(status)
        if model.computerQuiet {
          ADESettingsNotice(message: CloudIphoneModel.unreachableLine, tone: .warn)
        }
        if let error = model.actionError {
          ADESettingsNotice(message: error, tone: .warn)
        }
        if let account = accountStore.account,
           account.hoursLeftMilli <= 0,
           let holdLine = cloudFreeGithubHoldLine(account) {
          VStack(alignment: .leading, spacing: 8) {
            ADESettingsNotice(message: holdLine, tone: .warn)
            if account.hasActionableGitHubHoldForFreeCredits {
              GitHubAuthRecoveryControls(
                forCloudLaunch: true,
                connectAccessibilityIdentifier: "CloudPhone.ConnectGitHub",
                onConnected: {
                  await model.syncService.refreshCloudServerInstances()
                  pollGeneration += 1
                }
              )
            }
          }
        }
        VStack(alignment: .leading, spacing: 12) {
          if let line = model.endedLine ?? cloudIphoneEndLine(status.phone) {
            Text(line)
              .font(.system(size: 13.5))
              .foregroundStyle(ADEColor.textSecondary)
              .fixedSize(horizontal: false, vertical: true)
          }
          Button {
            ADEHaptics.light()
            Task {
              await model.start()
              pollGeneration += 1
            }
          } label: {
            if model.starting {
              HStack(spacing: 8) {
                ProgressView().tint(.white)
                Text("Starting…")
              }
            } else {
              Label("Start phone", systemImage: "play.fill")
            }
          }
          .buttonStyle(ADEKitButtonStyle(prominent: true, wide: true))
          .disabled(model.starting)
          Text("\(words.phoneStartNote(device: cloudIphoneDeviceName("iphone"), rate: phoneRatePair)) \(cloudIphoneIdleRule(status.phone))")
            .font(.system(size: 12))
            .foregroundStyle(ADEColor.textMuted)
            .fixedSize(horizontal: false, vertical: true)
        }
        .adeKitCard()
        if let account = accountStore.account, CloudPhoneProviderPicker.shows(account) {
          CloudPhoneProviderPicker(account: account, syncService: model.syncService)
            .adeKitCard()
        }
        CloudIphoneInspector(status: status, minutes: minutesLeft, words: words)
        Spacer(minLength: 0)
      }
      .padding(16)
    }
  }

  // MARK: - Ready

  private func readyContent(_ status: CloudIphoneStatus) -> some View {
    VStack(spacing: 10) {
      header(status)
        .padding(.horizontal, 16)
      if let notice = cloudIphoneStopNotice(status) {
        // One quiet warning line, not a banner (desktop's sheet).
        Label(notice, systemImage: "exclamationmark.triangle.fill")
          .font(.caption)
          .foregroundStyle(ADEColor.warning)
          .frame(maxWidth: .infinity, alignment: .leading)
          .fixedSize(horizontal: false, vertical: true)
          .padding(.horizontal, 16)
      }
      if let error = model.actionError {
        ADESettingsNotice(message: error, tone: .warn)
          .padding(.horizontal, 16)
      }
      GeometryReader { proxy in
        phoneFrame(proxy: proxy, device: status.phone?.device)
      }
      .padding(.horizontal, 16)
      controls
    }
    .padding(.top, 4)
  }

  private func phoneFrame(proxy: GeometryProxy, device: String?) -> some View {
    let points = cloudIphonePointSize(device)
    let aspect = points.width / points.height
    let width = max(1, min(proxy.size.width, proxy.size.height * aspect))
    let height = width / aspect
    return ZStack {
      RoundedRectangle(cornerRadius: 24, style: .continuous)
        .fill(Color.black)
      if let link = model.link, let url = cloudIphoneViewURL(link.url), model.linkError == nil {
        NoMacViewerWebView(url: url, allowsNavigation: cloudIphoneAllowsNavigation, onLoadError: { model.pageFailed($0) })
      } else if model.isPreview {
        // A DEBUG preview has no live page: a clean stand-in screen, not a spinner.
        CloudIphonePreviewScreen()
      } else if model.linkLoading {
        ProgressView().tint(.white)
      } else if let error = model.linkError {
        VStack(spacing: 10) {
          Text(error)
            .font(.system(size: 12.5))
            .foregroundStyle(.white.opacity(0.8))
            .multilineTextAlignment(.center)
            .fixedSize(horizontal: false, vertical: true)
          Button("Try again", action: retry)
            .buttonStyle(ADEKitButtonStyle())
        }
        .padding(20)
      } else {
        ProgressView().tint(.white)
      }
    }
    .frame(width: width, height: height)
    .clipShape(RoundedRectangle(cornerRadius: 24, style: .continuous))
    .frame(maxWidth: .infinity, maxHeight: .infinity)
    .accessibilityElement(children: .contain)
    .accessibilityLabel("\(cloudIphoneDeviceName(device)) screen")
  }

  private var controls: some View {
    // Side by side; stacked at the largest text sizes, where three don't fit.
    let layout = dynamicTypeSize.isAccessibilitySize ? AnyLayout(VStackLayout(alignment: .leading, spacing: 8)) : AnyLayout(HStackLayout(spacing: 8))
    return layout {
      Button {
        ADEHaptics.light()
        Task { await model.screenshot() }
      } label: {
        if model.screenshotting {
          ProgressView()
        } else if model.keepsOn {
          // Three buttons share the row: the camera alone, named for VoiceOver.
          Label("Screenshot", systemImage: "camera").labelStyle(.iconOnly)
        } else {
          Label("Screenshot", systemImage: "camera")
        }
      }
      .buttonStyle(ADEKitButtonStyle())
      .disabled(model.screenshotting || model.stopping)
      .accessibilityLabel("Screenshot")

      if !dynamicTypeSize.isAccessibilitySize { Spacer(minLength: 8) }

      if model.keepsOn {
        // One cheap call to the phone, which counts as use: its idle stop starts over.
        Button {
          ADEHaptics.light()
          Task { await model.keepOn() }
        } label: {
          Label(model.keeping ? "Keeping on" : "Keep on", systemImage: "hand.tap")
        }
        .buttonStyle(ADEKitButtonStyle())
        .disabled(model.keeping || model.stopping)
        .accessibilityHint("Starts the idle stop over. It never starts a phone.")
      }

      stopButton(wide: false)
    }
    .padding(.horizontal, 16)
    .padding(.bottom, 10)
  }

  private func stopButton(wide: Bool) -> some View {
    Button {
      ADEHaptics.light()
      Task {
        await model.stop()
        pollGeneration += 1
      }
    } label: {
      if model.stopping {
        ProgressView()
      } else {
        Label("Stop phone", systemImage: "stop.fill")
      }
    }
    .buttonStyle(ADEKitButtonStyle(tone: .crit, wide: wide))
    .disabled(model.stopping || model.screenshotting)
    .accessibilityHint("Ends the cloud iPhone. Its apps and their data go; the project stays.")
  }

  // MARK: - Live, but the chat's computer can't show it

  /// The account server still has the phone when the chat's computer can't answer: a live,
  /// billing phone is never on screen without Stop.
  private func unreachableContent(_ status: CloudIphoneStatus) -> some View {
    ScrollView {
      VStack(alignment: .leading, spacing: 14) {
        header(status)
        if let error = model.actionError {
          ADESettingsNotice(message: "Couldn't stop the \(Brand.cloudName) iPhone: \(error)", tone: .warn)
        } else {
          ADESettingsNotice(message: CloudIphoneModel.strandedLine, tone: .warn)
        }
        VStack(alignment: .leading, spacing: 12) {
          if !model.supported {
            Text(CloudIphoneModel.unsupportedLine)
              .font(.system(size: 13.5))
              .foregroundStyle(ADEColor.textSecondary)
              .fixedSize(horizontal: false, vertical: true)
          }
          stopButton(wide: true)
          Text(cloudIphoneIdleRule(status.phone))
            .font(.system(size: 12))
            .foregroundStyle(ADEColor.textMuted)
            .fixedSize(horizontal: false, vertical: true)
        }
        .adeKitCard()
        Spacer(minLength: 0)
      }
      .padding(16)
    }
  }

  // MARK: - Shared pieces

  /// The Midnight-glass hero: the device, its state and the run, with why it
  /// has its price; while it runs, desktop's even 2x2 grid under it.
  private func header(_ status: CloudIphoneStatus) -> some View {
    VStack(alignment: .leading, spacing: 10) {
      let reason = status.phone != nil ? phonePriceNow?.reason : nil
      let creditsLeft = minutesLeft.map { words.phoneLeft($0).text }
      if !status.isReady {
        CloudMachineHeroCard(hero: cloudIphoneHero(status, reason: reason, creditsLeft: creditsLeft))
      }
      if status.isReady, let phone = status.phone {
        // A clock for the grid only, while the phone runs and the sheet is up:
        // every second in the idle stop's last 90 seconds, else every 15.
        let idleLeft = cloudIphoneIdleLeft(status: status, phone: phone, now: Date())
        TimelineView(CloudIdleCountdownSchedule(deadline: idleLeft.map { Date().addingTimeInterval($0) })) { context in
          // The hero's "Up …" and the grid share one clock.
          VStack(alignment: .leading, spacing: 10) {
            CloudMachineHeroCard(hero: cloudIphoneHero(status, reason: reason, creditsLeft: creditsLeft, perMinuteMilli: phoneRateMilliPerMinute, words: words, now: context.date))
            CloudIphoneRunGrid(
              status: status, minutes: minutesLeft, phone: phone, now: context.date,
              perMinuteMilli: phoneRateMilliPerMinute,
              creditsLeft: accountStore.account?.displayHoursLeftMilli.map(words.amount), words: words
            )
          }
        }
      }
    }
  }

  /// What the phone costs a minute now: the server's price, else the account's rate.
  private var phoneRateMilliPerMinute: Double {
    // The server's price only when it is this phone's (or names none).
    if let price = accountStore.account?.pricing?.phone, price.phoneId == nil || price.phoneId == model.status?.phone?.id {
      return Double(price.rateMilli)
    }
    return Double(words.phoneMilliPerMinute)
  }

  private func failedContent(_ message: String) -> some View {
    ScrollView {
      VStack(alignment: .leading, spacing: 14) {
        ADESettingsNotice(message: message, tone: .warn, actionTitle: "Try again", action: retry)
      }
      .padding(16)
    }
  }

  private func noticeContent(_ message: String) -> some View {
    ScrollView {
      VStack(alignment: .leading, spacing: 14) {
        ADESettingsNotice(message: message, tone: .neutral)
      }
      .padding(16)
    }
  }

  private func retry() {
    model.prepareToRetry()
    pollGeneration += 1
  }
}

// MARK: - Model

/// The sheet's state: the status, the live link and the three actions. The
/// read loop runs only while the sheet is on screen.
@MainActor
final class CloudIphoneModel: ObservableObject {
  @Published private(set) var status: CloudIphoneStatus?
  /// Counts finished status reads, so the sheet can read the price again with
  /// each one while the phone is ready (its price can change at any message).
  @Published private(set) var statusReads = 0
  /// The first status read's failure, with Try again. Kept off when a later
  /// poll fails, so the phone on screen is not replaced by a notice.
  @Published private(set) var loadError: String?
  @Published private(set) var link: CloudIphoneViewLink?
  /// A failed link read, or the page's own failure. The web view writes it.
  @Published var linkError: String?
  @Published private(set) var linkLoading = false
  @Published private(set) var starting = false
  @Published private(set) var stopping = false
  @Published private(set) var screenshotting = false
  @Published private(set) var keeping = false
  @Published private(set) var actionError: String?
  /// Why the phone on screen went away, once the sheet sees it end: a phone
  /// that ended by itself is no longer in the status, so its reason is kept here.
  @Published private(set) var endedLine: String?
  /// The status came from the account server: the chat's computer couldn't answer (or
  /// can't show the phone) while a phone is live. The account is read only then.
  @Published private(set) var viaAccount = false
  /// The chat's computer didn't answer the last read.
  @Published private(set) var computerQuiet = false
  /// One account read may look for a live phone the sheet never saw (opened while the
  /// computer was already quiet); spent on an answer with none, given back by Try again.
  private var accountLookLeft = true
  @Published var toast: ADEToastMessage?

  let sessionId: String
  private let service: SyncService
  var syncService: SyncService { service }
  /// Only the newest read lands.
  private var statusRequest = 0
  private var linkRequest = 0
  /// When the link is replaced (ms): a minute before it expires.
  private var linkDueAt: Double = 0

  /// While it starts, or waits in line for a free phone.
  static let startingPollNanoseconds: UInt64 = 3_000_000_000
  /// While it is off: access can change on the account.
  static let offPollNanoseconds: UInt64 = 20_000_000_000
  /// While it is ready: the page sends no news when the phone stops on its
  /// own (idle, its time limit), so the status is read this often.
  static let livePollMilliseconds: Double = 30_000
  /// A link is replaced this long before it stops working.
  static let linkRefreshLeadMilliseconds: Double = 60_000
  /// An answer that names no expiry is asked for again this often, never in
  /// a tight loop.
  static let linkRetryWithoutExpiryMilliseconds: Double = 60_000
  /// While the status comes from the account server.
  static let accountPollNanoseconds: UInt64 = 15_000_000_000

  static let unsupportedLine = "The machine this chat runs on needs a newer \(Brand.name) to show the \(Brand.cloudName) iPhone."
  static let unreachableLine = "The computer this chat runs on isn't answering, so the phone can't be shown here."
  /// The desktop and web panes' words for the same state.
  static let strandedLine = "The \(Brand.cloudName) iPhone is still on and uses credits, but its computer isn't answering."

  init(sessionId: String, syncService: SyncService) {
    self.sessionId = sessionId
    self.service = syncService
  }

  var supported: Bool {
    #if DEBUG
    if previewSeeded { return true }
    #endif
    return service.supportsCloudIphone(sessionId: sessionId)
  }

  /// The phone's own page can be shown: it is on, and its computer answers.
  var showsPhone: Bool { status?.isReady == true && !viaAccount }

  /// A DEBUG preview's seeded model: no live page behind it.
  var isPreview: Bool {
    #if DEBUG
    previewSeeded
    #else
    false
    #endif
  }

  /// Seeds an already-fetched status snapshot so `LiveStage` renders its first
  /// frame immediately before the refresh loop catches up.
  func seedInitial(_ next: CloudIphoneStatus) {
    status = next
    CloudIphoneLiveStore.shared.noteStatus(next)
  }

  #if DEBUG
  private var previewSeeded = false

  /// A DEBUG preview's phone: the status a read would have answered, with no machine behind it.
  func seedPreview(_ next: CloudIphoneStatus) {
    previewSeeded = true
    status = next
    CloudIphoneLiveStore.shared.noteStatus(next)
  }
  #endif

  /// Read while the sheet is up: every 3 s while it starts, every 20 s while
  /// it is off, and every 30 s while it is ready, so a phone that stopped on
  /// its own shows Start again. While ready the link is also kept alive.
  func run() async {
    if status == nil { await refreshStatus() }
    while !Task.isCancelled {
      if status?.isReady == true, !viaAccount {
        if link == nil, linkError == nil { await refreshLink() }
        guard link != nil, linkError == nil else { return }
        let untilLinkDue = linkDueAt - Date().timeIntervalSince1970 * 1000
        if untilLinkDue > 0 {
          let wait = min(untilLinkDue, Self.livePollMilliseconds)
          do { try await Task.sleep(nanoseconds: UInt64(wait * 1_000_000)) } catch { return }
          guard !Task.isCancelled else { return }
          await refreshStatus()
          // Ended: the off state reads on. Still on: the link waits its turn.
          if status?.isReady != true || linkDueAt > Date().timeIntervalSince1970 * 1000 { continue }
        }
        await refreshLink()
        guard link != nil, linkError == nil else { return }
        continue
      }
      let startingNow = status?.isStarting == true || starting
      let wait = viaAccount
        ? Self.accountPollNanoseconds
        : (startingNow ? Self.startingPollNanoseconds : Self.offPollNanoseconds)
      do { try await Task.sleep(nanoseconds: wait) } catch { return }
      guard !Task.isCancelled else { return }
      await refreshStatus()
    }
  }

  func refreshStatus() async {
    statusRequest += 1
    let request = statusRequest
    let cloudGen = CloudIphoneLiveStore.shared.generation
    defer { if request == statusRequest { statusReads &+= 1 } }
    guard supported else {
      await readThroughAccount(request, cloudGen: cloudGen)
      return
    }
    do {
      let next = try await service.fetchCloudIphoneStatus(sessionId: sessionId)
      guard request == statusRequest else { return }
      if viaAccount {
        // The computer answers again: the live picture comes back through it.
        viaAccount = false
        actionError = nil
      }
      computerQuiet = false
      apply(next, cloudGen: cloudGen)
    } catch {
      guard request == statusRequest else { return }
      computerQuiet = true
      if await readThroughAccount(request, cloudGen: cloudGen) { return }
      if status == nil { loadError = Self.message(for: error) }
    }
  }

  private func apply(_ next: CloudIphoneStatus, cloudGen: Int? = nil) {
    if next.isReady || next.isStarting {
      endedLine = nil
    } else if status?.isReady == true || status?.isStarting == true {
      endedLine = cloudIphoneEndLine(next.phone) ?? "The phone stopped."
    }
    status = next
    CloudIphoneLiveStore.shared.noteStatus(next, generation: cloudGen)
    loadError = nil
    if !next.isReady || viaAccount {
      link = nil
      linkError = nil
    }
  }

  /// The chat's computer couldn't answer, or can't show the phone: the account server
  /// still knows it. Read only while a phone is live (or once, to look for one the sheet
  /// never saw), so it stops once the phone ended and nothing reads while none lives.
  /// True when the answer was used.
  @discardableResult
  private func readThroughAccount(_ request: Int, cloudGen: Int? = nil) async -> Bool {
    let showedLive = status?.isReady == true || status?.isStarting == true
    guard showedLive || viaAccount || accountLookLeft else { return false }
    let next: CloudIphoneStatus
    do {
      guard let client = await service.cloudServerClient() else { throw CloudServerClient.Failure.transport }
      next = try await client.phoneState()
    } catch {
      cloudIphoneLog.notice("account phone read failed error=\(CrashReporting.redactedErrorDescription(error), privacy: .public)")
      guard request == statusRequest else { return true }
      // Neither answers: the phone last read live keeps its Stop.
      guard showedLive else { return false }
      viaAccount = true
      link = nil
      linkError = nil
      return true
    }
    guard request == statusRequest else { return true }
    let live = next.isReady || next.isStarting
    if live {
      viaAccount = true
      apply(next, cloudGen: cloudGen)
      return true
    }
    // No live phone: the account is not read again until one is seen or Try again.
    accountLookLeft = false
    let wasStranded = viaAccount
    viaAccount = false
    guard showedLive || wasStranded else { return false }
    if supported {
      apply(next, cloudGen: cloudGen)
    } else {
      // On a machine that can't show it, only the notice is left.
      status = nil
    }
    return true
  }

  /// The live page failing to load is seen only here, so the phone reports
  /// it (`capture` drops offline and other benign network states). The
  /// brain reports every failed call it answers, so those are not sent twice.
  func pageFailed(_ error: Error) {
    CrashReporting.capture(error, context: ["area": "cloud_iphone.page"])
    linkError = "The phone's page couldn't load. \(error.localizedDescription)"
  }

  func refreshLink() async {
    guard supported else { return }
    linkRequest += 1
    let request = linkRequest
    linkLoading = true
    linkError = nil
    defer { if request == linkRequest { linkLoading = false } }
    do {
      let next = try await service.fetchCloudIphoneView(sessionId: sessionId, control: true)
      guard request == linkRequest else { return }
      guard cloudIphoneViewURL(next.url) != nil else {
        // The brain's answer was fine, so only the phone sees this: it reports it.
        CrashReporting.capture(
          NSError(domain: "ADE.CloudIphone", code: 1, userInfo: [NSLocalizedDescriptionKey: "The view link isn't one the sheet can open."]),
          context: ["area": "cloud_iphone.view_link"]
        )
        linkError = "The cloud answered with a link \(Brand.name) can't open."
        return
      }
      link = next
      // A minute before it expires; an answer that names no expiry is asked
      // for again after a minute, never in a tight loop.
      let now = Date().timeIntervalSince1970 * 1000
      linkDueAt = next.expiresAt > 0
        ? min(max(next.expiresAt - Self.linkRefreshLeadMilliseconds, now + Self.linkRetryWithoutExpiryMilliseconds), now + 86_400_000)
        : now + Self.linkRetryWithoutExpiryMilliseconds
    } catch {
      guard request == linkRequest else { return }
      linkError = Self.message(for: error)
    }
  }

  func start() async {
    guard !starting else { return }
    starting = true
    actionError = nil
    defer { starting = false }
    do {
      try await service.startCloudIphone(sessionId: sessionId)
      await refreshStatus()
    } catch {
      actionError = Self.message(for: error)
      ADEHaptics.error()
    }
  }

  func stop() async {
    guard !stopping else { return }
    stopping = true
    actionError = nil
    defer { stopping = false }
    var stopped = false
    var stoppedThroughAccount = false
    do {
      // A computer that didn't answer the last read goes untried: calling it
      // would wake a sleeping one (and spend its time) just to stop the phone.
      if viaAccount || computerQuiet || !supported {
        try await stopThroughAccount()
        stoppedThroughAccount = true
      } else {
        do {
          _ = try await service.stopCloudIphone(sessionId: sessionId)
        } catch {
          // The account server stops the phone with no computer.
          cloudIphoneLog.notice("stop through the computer failed, stopping through the account error=\(CrashReporting.redactedErrorDescription(error), privacy: .public)")
          try await stopThroughAccount()
          stoppedThroughAccount = true
        }
      }
      stopped = true
      link = nil
      linkError = nil
      ADEHaptics.success()
    } catch {
      actionError = Self.message(for: error)
      ADEHaptics.error()
    }
    if stoppedThroughAccount {
      // Read the answer where the stop went: the stranded state clears at
      // once, and a sleeping computer is not asked (or woken) for it.
      statusRequest += 1
      if !(await readThroughAccount(statusRequest)) { await refreshStatus() }
    } else {
      await refreshStatus()
    }
    // Stopped from this sheet: the person knows why it is off.
    if stopped { endedLine = nil }
  }

  /// Stops the phone on screen through the account server. A phone that is no longer the
  /// live one (`stopped: false`) has already stopped.
  private func stopThroughAccount() async throws {
    guard let client = await service.cloudServerClient() else {
      throw NSError(domain: "ADE.CloudIphone", code: 2, userInfo: [NSLocalizedDescriptionKey: "Sign in to \(Brand.name) to stop the phone from here."])
    }
    try await client.stopPhone(phoneId: status?.phone?.id)
  }

  func screenshot() async {
    guard !screenshotting else { return }
    screenshotting = true
    actionError = nil
    defer { screenshotting = false }
    do {
      let artifactId = try await service.captureCloudIphoneScreenshot(sessionId: sessionId)
      ADEHaptics.success()
      toast = ADEToastMessage(
        text: artifactId == nil
          ? "Screenshot taken, but it couldn't be added to Proof."
          : "Screenshot saved to Proof.",
        kind: artifactId == nil ? .info : .success
      )
    } catch {
      actionError = Self.message(for: error)
      ADEHaptics.error()
    }
  }

  /// The chat's brain has Keep on, and the phone runs.
  var keepsOn: Bool {
    status?.isReady == true && !viaAccount && (isPreview || service.supportsCloudIphoneKeepOn(sessionId: sessionId))
  }

  /// "Keep on": the phone's idle stop starts over; then the status is read again.
  func keepOn() async {
    guard !keeping else { return }
    keeping = true
    actionError = nil
    defer { keeping = false }
    do {
      if try await service.keepCloudIphoneOn(sessionId: sessionId) {
        ADEHaptics.success()
      } else {
        actionError = "Couldn't keep it on: the phone isn't ready any more."
        ADEHaptics.error()
      }
    } catch {
      actionError = "Couldn't keep it on: \(Self.message(for: error))"
      ADEHaptics.error()
    }
    // Either way the status is read again, so a phone that ended clears at once.
    await refreshStatus()
  }

  func keepAlive() async -> Bool {
    guard supported else { return false }
    do {
      let ok = try await service.keepCloudIphoneOn(sessionId: sessionId)
      await refreshStatus()
      return ok
    } catch {
      actionError = Self.message(for: error)
      ADEHaptics.error()
      return false
    }
  }

  /// Try again drops a failed page or link so the loop reads a fresh one.
  func prepareToRetry() {
    actionError = nil
    loadError = nil
    accountLookLeft = true
    if linkError != nil {
      linkError = nil
      link = nil
    }
  }

  private static func message(for error: Error) -> String {
    cloudPhoneWords(SyncUserFacingError.message(for: error))
      ?? "The \(Brand.cloudName) iPhone couldn't do that."
  }
}

// MARK: - Words and sizes

/// The phone's model, from the status's device id.
func cloudIphoneDeviceName(_ device: String?) -> String {
  switch device {
  case "ipad": return "iPad Pro 11-inch (M5)"
  case "iphone-pro-max": return "iPhone 17 Pro Max"
  case "iphone-duo": return "iPhone Duo"
  default: return "iPhone 17 Pro"
  }
}

/// The phone's own points, the same shape the desktop's body draws.
func cloudIphonePointSize(_ device: String?) -> CGSize {
  switch device {
  case "ipad": return CGSize(width: 834, height: 1210)
  case "iphone-pro-max": return CGSize(width: 440, height: 956)
  // Its outer screen, which it boots on; folded open the stream shows the inner one.
  case "iphone-duo": return CGSize(width: 466, height: 678)
  default: return CGSize(width: 402, height: 874)
  }
}

/// NoMac's viewer page, and nothing else.
func cloudIphoneViewURL(_ raw: String) -> URL? {
  guard let url = URL(string: raw.trimmingCharacters(in: .whitespacesAndNewlines)),
        url.scheme?.lowercased() == "https"
  else { return nil }
  if cloudIphoneIsAdeViewer(url) { return url }
  guard cloudIsNoMacPage(url), url.path.hasPrefix("/simulator-use/view/") else { return nil }
  return url
}

/// ADE's own viewer page (a Revyl phone): `/cloud/phone/viewer` on ADE's account server.
private func cloudIphoneIsAdeViewer(_ url: URL) -> Bool {
  guard url.scheme?.lowercased() == "https", url.path == "/cloud/phone/viewer", let host = url.host?.lowercased() else { return false }
  var hosts: Set<String> = [
    "ade-account-directory-production.arulsharma1028.workers.dev",
    "ade-account-directory.arulsharma1028.workers.dev",
  ]
  if let own = AccountConfig.directoryBaseURL?.host?.lowercased() { hosts.insert(own) }
  return hosts.contains(host)
}

/// A page the viewer may navigate to: NoMac's own site, or ADE's viewer page.
func cloudIphoneAllowsNavigation(_ url: URL) -> Bool {
  cloudIsNoMacPage(url) || cloudIphoneIsAdeViewer(url)
}

/// The phone's idle stop in whole minutes: the server's word for it, else NoMac's 2.
func cloudIphoneIdleMinutes(_ phone: CloudIphoneStatus.Phone?) -> Int {
  guard let seconds = phone?.idleSeconds, seconds > 0 else { return 2 }
  return max(1, Int((Double(seconds) / 60).rounded()))
}

/// The idle stop, said while the phone runs and before it starts.
func cloudIphoneIdleRule(_ phone: CloudIphoneStatus.Phone?) -> String {
  "Stops after \(cloudIphoneIdleMinutes(phone)) minutes with no taps or agent use."
}

/// Why the phone ended, in the phone's words.
func cloudIphoneEndLine(_ phone: CloudIphoneStatus.Phone?) -> String? {
  guard let phone, phone.state == "ended" else { return nil }
  switch phone.endReason {
  case "stopped": return "You stopped it."
  case "idle": return "It stopped after \(cloudIphoneIdleMinutes(phone)) minutes with no taps or agent use."
  case "time_limit": return "It reached its 2-hour limit."
  // No per-phone billing mode reaches the app, and a phone started before
  // credits keeps its minutes: one line that is true for both.
  case "spend_cap": return "It reached its spend limit."
  case "phone_server_exited": return "The phone's own server stopped working. Start it again."
  default: return "It ended."
  }
}

/// The first step's words while the phone starts, or waits in line.
func cloudIphoneStartingLine(_ status: CloudIphoneStatus, now: Date = Date()) -> String {
  if let queueUntil = status.phone?.queueUntil, queueUntil > now.timeIntervalSince1970 * 1000 {
    return "Waiting for a free phone. It starts by \(cloudIphoneTime(queueUntil))."
  }
  return "Booting device"
}

/// What the phone's running job is, in the desktop's words.
func cloudIphoneJobLabel(_ tool: String) -> String {
  switch tool {
  case "tests_run": return "Running tests"
  case "app_control": return "Opening the app"
  case "app_install": return "Installing the app"
  default: return "Building the app"
  }
}

/// The cloud iPhone's boot, with the app that builds for it: the live viewer and the sheet.
struct CloudIphoneBootView: View {
  let status: CloudIphoneStatus

  var body: some View {
    let device = status.phone?.device
    DeviceBootView(
      family: device == "ipad" ? "ipad" : "iphone",
      name: cloudIphoneDeviceName(device),
      subtitle: [status.toolchains.first?.sdk, Brand.cloudName].compactMap { $0 }.joined(separator: " · "),
      step: status.isReady ? .streaming : .booting,
      bootingLabel: cloudIphoneStartingLine(status),
      slowNote: "The first boot of a simulator can take a minute.",
      build: status.build.map { build in
        DeviceBootBuild(
          label: cloudIphoneJobLabel(build.tool),
          startedAt: build.startedAt,
          line: build.line,
          logLink: build.logLink.flatMap(URL.init(string:)).flatMap { $0.scheme == "https" ? $0 : nil }
        )
      }
    )
  }
}

/// A sentence about the phone's coming stop, while one is up.
func cloudIphoneStopNotice(_ status: CloudIphoneStatus) -> String? {
  guard status.isReady,
        let notice = status.phone?.stopNotice?.trimmingCharacters(in: .whitespacesAndNewlines),
        !notice.isEmpty
  else { return nil }
  return notice
}

/// "3:42 PM" in the phone's own clock.
func cloudIphoneTime(_ ms: Double) -> String {
  let formatter = DateFormatter()
  formatter.locale = Locale.current
  formatter.timeStyle = .short
  formatter.dateStyle = .none
  return formatter.string(from: Date(timeIntervalSince1970: ms / 1000))
}

/// Why the phone cannot be shown. The same words for every access but `on`
/// (an older host's `soon` too): nothing says it is coming.
func cloudIphoneAccessFallback(_ access: String) -> String {
  "The \(Brand.cloudName) iPhone isn't available on this account."
}
