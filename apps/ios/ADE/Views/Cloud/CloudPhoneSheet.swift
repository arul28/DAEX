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
      } else if status.isStarting || model.starting {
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
    VStack(alignment: .leading, spacing: 14) {
      header(status)
      VStack(alignment: .leading, spacing: 10) {
        HStack(spacing: 10) {
          ProgressView()
          Text(cloudIphoneStartingLine(status))
            .font(.system(size: 14, weight: .medium))
            .foregroundStyle(ADEColor.textPrimary)
            .fixedSize(horizontal: false, vertical: true)
        }
        Text("The chat's agents can use it as soon as it's ready.")
          .font(.system(size: 12.5))
          .foregroundStyle(ADEColor.textSecondary)
          .fixedSize(horizontal: false, vertical: true)
      }
      .adeKitCard()
      Spacer(minLength: 0)
    }
    .padding(16)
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
        CloudIphoneInspector(status: status, words: words)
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
      Text(cloudIphoneIdleRule(status.phone))
        .font(.system(size: 12))
        .foregroundStyle(ADEColor.textMuted)
        .frame(maxWidth: .infinity, alignment: .leading)
        .fixedSize(horizontal: false, vertical: true)
        .padding(.horizontal, 16)
      if let notice = cloudIphoneStopNotice(status) {
        Text(notice)
          .font(.system(size: 12))
          .foregroundStyle(ADEColor.warning)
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
    HStack(spacing: 8) {
      Button {
        ADEHaptics.light()
        Task { await model.screenshot() }
      } label: {
        if model.screenshotting {
          ProgressView()
        } else {
          Label("Screenshot", systemImage: "camera")
        }
      }
      .buttonStyle(ADEKitButtonStyle())
      .disabled(model.screenshotting || model.stopping)

      Spacer(minLength: 8)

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
        Label("Stop", systemImage: "stop.fill")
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

  /// The Midnight-glass hero: the device, what it can build, its state, the
  /// run and the price now; while it runs, the session and idle bars under it.
  private func header(_ status: CloudIphoneStatus) -> some View {
    VStack(alignment: .leading, spacing: 10) {
      CloudMachineHeroCard(hero: cloudIphoneHero(status, price: status.phone != nil ? phonePriceNow : nil, minutesLeft: status.minutes.map { words.phoneLeft($0).text }))
      if status.isReady, let phone = status.phone {
        // A small clock for the bars only, while the phone runs and the sheet is up.
        TimelineView(.periodic(from: .now, by: 15)) { context in
          CloudIphoneRunBars(status: status, phone: phone, now: context.date, perMinuteMilli: phoneRateMilliPerMinute, words: words)
        }
      }
    }
  }

  /// What the phone costs a minute now: the server's price, else the account's rate.
  private var phoneRateMilliPerMinute: Double {
    if let price = accountStore.account?.pricing?.phone { return Double(price.rateMilli) }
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

  /// A DEBUG preview's seeded model: no live page behind it.
  var isPreview: Bool {
    #if DEBUG
    previewSeeded
    #else
    false
    #endif
  }

  #if DEBUG
  private var previewSeeded = false

  /// A DEBUG preview's phone: the status a read would have answered, with no machine behind it.
  func seedPreview(_ next: CloudIphoneStatus) {
    previewSeeded = true
    status = next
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
    defer { if request == statusRequest { statusReads &+= 1 } }
    guard supported else {
      await readThroughAccount(request)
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
      apply(next)
    } catch {
      guard request == statusRequest else { return }
      computerQuiet = true
      if await readThroughAccount(request) { return }
      if status == nil { loadError = Self.message(for: error) }
    }
  }

  private func apply(_ next: CloudIphoneStatus) {
    if next.isReady || next.isStarting {
      endedLine = nil
    } else if status?.isReady == true || status?.isStarting == true {
      endedLine = cloudIphoneEndLine(next.phone) ?? "The phone stopped."
    }
    status = next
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
  private func readThroughAccount(_ request: Int) async -> Bool {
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
      apply(next)
      return true
    }
    // No live phone: the account is not read again until one is seen or Try again.
    accountLookLeft = false
    let wasStranded = viaAccount
    viaAccount = false
    guard showedLive || wasStranded else { return false }
    if supported {
      apply(next)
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

// MARK: - The phone's card

/// The Cloud iPhone's hero: never a provider's name, only what it is and can do.
func cloudIphoneHero(_ status: CloudIphoneStatus, price: (short: String, reason: String?)?, minutesLeft: String?, now: Date = Date()) -> CloudMachineHero {
  let phone = status.phone
  let stateText: String
  let tone: ADEKitTone
  if status.isReady {
    stateText = "Running"
    tone = .ok
  } else if status.isStarting {
    stateText = phone?.queueUntil.map { $0 > now.timeIntervalSince1970 * 1000 } == true ? "Waiting" : "Starting"
    tone = .warn
  } else {
    stateText = "Off"
    tone = .neutral
  }
  var run: [String] = []
  if status.isReady, let readyAt = phone?.readyAt {
    run.append("Up \(cloudUptimeText(now.timeIntervalSince1970 * 1000 - readyAt))")
  }
  if status.isReady, phone?.personAt != nil { run.append("You're driving") }
  if let minutesLeft, !status.isReady { run.append(minutesLeft) }
  return CloudMachineHero(
    kind: .iphone,
    device: phone?.device ?? "iphone",
    title: cloudIphoneDeviceName(phone?.device),
    subtitle: cloudIphoneToolchainLine(status.toolchains.first),
    stateText: stateText,
    stateTone: tone,
    run: run.isEmpty ? nil : run.joined(separator: " · "),
    agentsLit: status.isReady && phone?.personAt == nil && status.lastActivityAt != nil,
    rate: price?.short ?? (status.isReady ? minutesLeft : nil),
    rateOther: price != nil && status.isReady ? minutesLeft : nil,
    rateWhy: price?.reason
  )
}

/// "Xcode 27.2 · iOS 27.2 · Builds before the phone": what its builds use, in one line.
func cloudIphoneToolchainLine(_ toolchain: CloudIphoneStatus.Toolchain?) -> String? {
  guard let toolchain else { return nil }
  let parts = [
    toolchain.xcode.map { "Xcode \($0)" },
    toolchain.sdk,
    toolchain.buildsBeforePhone ? "Builds before the phone" : "Builds on the phone",
  ].compactMap { $0 }
  return parts.isEmpty ? nil : parts.joined(separator: " · ")
}

/// "Taps and screenshots", "Performance", for an ability's id.
func cloudIphoneAbilityWord(_ ability: String) -> String {
  switch ability {
  case "tests": return "XCTest runs"
  case "uninstall": return "Uninstall apps"
  case "storekit": return "StoreKit testing"
  case "locale": return "Language and region"
  case "timezone": return "Time zone"
  case "statusBar": return "Status bar overrides"
  case "launchEnv": return "Launch settings"
  case "foldBook": return "Fold to book"
  case "perf": return "Performance traces"
  case "shake": return "Shake"
  case "orientation": return "Rotation"
  case "pinch": return "Pinch"
  case "metal": return "Metal shaders"
  default: return ability
  }
}

/// While the phone runs: how long of its 2 hours it has run, when it stops
/// with nothing to do (paired with its idle time from the server, never a
/// fixed number), and what this run cost so far.
struct CloudIphoneRunBars: View {
  let status: CloudIphoneStatus
  let phone: CloudIphoneStatus.Phone
  let now: Date
  let perMinuteMilli: Double
  let words: CloudBalanceWords

  /// A phone's longest run.
  static let maxSeconds: Double = 2 * 60 * 60

  var body: some View {
    let nowMs = now.timeIntervalSince1970 * 1000
    let up = phone.readyAt.map { max(0, (nowMs - $0) / 1000) }
    VStack(alignment: .leading, spacing: 10) {
      if let up {
        bar(
          label: "Session",
          value: "\(cloudUptimeText(up * 1000)) / 2h max",
          fraction: up / Self.maxSeconds,
          tint: CloudBrandColor.mark
        )
      }
      if let idle = idleLeft(nowMs: nowMs) {
        bar(
          label: "Idle stop",
          value: idle.seconds > 0 ? "in \(idle.text)" : "Stopping soon",
          fraction: idle.fraction,
          tint: idle.seconds < 90 ? ADEColor.warning : CloudBrandColor.lampText
        )
      }
      let facts = runFacts(up: up)
      if !facts.isEmpty {
        Text(facts.joined(separator: " · "))
          .font(.caption)
          .monospacedDigit()
          .foregroundStyle(ADEColor.textSecondary)
          .fixedSize(horizontal: false, vertical: true)
      }
    }
    .padding(12)
    .adeKitCard(padding: nil)
  }

  /// The idle stop: the server's idle time after the last use this phone or
  /// a person made of it. Nil when no use is known (another machine may use it).
  private func idleLeft(nowMs: Double) -> (text: String, seconds: Double, fraction: Double)? {
    let last = [status.lastActivityAt, phone.personAt].compactMap { $0 }.max()
    guard let last else { return nil }
    let idleSeconds = Double(cloudIphoneIdleMinutes(phone) * 60)
    let left = max(0, (last + idleSeconds * 1000 - nowMs) / 1000)
    let text = left >= 90 ? "\(Int((left / 60).rounded(.up)))m" : left >= 60 ? "1m \(Int(left) - 60)s" : "\(Int(left))s"
    return (text, left, idleSeconds > 0 ? left / idleSeconds : 0)
  }

  private func runFacts(up: Double?) -> [String] {
    var facts: [String] = []
    if let up, perMinuteMilli > 0 {
      let milli = perMinuteMilli * up / 60
      let number = cloudCreditsNumber(milli, words: words)
      facts.append("~\(number) \(number == "1" ? "credit" : "credits") this run")
    }
    if let use = status.chatUse, use.phones > 0 {
      let minutes = use.minutes.formatted(.number.precision(.fractionLength(0...1)))
      facts.append("This chat: \(use.partial ? "at least " : "")\(minutes) min on \(use.phones == 1 ? "1 phone" : "\(use.phones) phones")")
    }
    return facts
  }

  private func bar(label: String, value: String, fraction: Double, tint: Color) -> some View {
    VStack(alignment: .leading, spacing: 5) {
      HStack(alignment: .firstTextBaseline) {
        Text(label).font(.caption.weight(.semibold)).foregroundStyle(ADEColor.textMuted)
        Spacer(minLength: 8)
        Text(value).font(.caption.weight(.semibold)).monospacedDigit().foregroundStyle(ADEColor.textPrimary)
      }
      CloudSegmentBar(segments: [min(1, max(0, fraction))], tint: tint)
    }
    .accessibilityElement(children: .combine)
  }
}

/// The phone's inspector: what it can and can't do, its builds, and this
/// period's recent runs. Shown with no phone running.
struct CloudIphoneInspector: View {
  let status: CloudIphoneStatus
  let words: CloudBalanceWords
  @State private var open = false
  @Environment(\.accessibilityReduceMotion) private var reduceMotion

  var body: some View {
    if !status.abilities.isEmpty || !status.recent.isEmpty || !status.toolchains.isEmpty {
      VStack(alignment: .leading, spacing: 0) {
        Button {
          if reduceMotion { open.toggle() } else { withAnimation(.snappy(duration: 0.2)) { open.toggle() } }
        } label: {
          HStack(spacing: 10) {
            Image(systemName: "list.bullet.rectangle").foregroundStyle(ADEColor.textSecondary).frame(width: 24).accessibilityHidden(true)
            Text("Phone inspector").font(.body).foregroundStyle(ADEColor.textPrimary)
            Spacer(minLength: 8)
            Image(systemName: "chevron.right")
              .font(.caption.weight(.bold))
              .foregroundStyle(ADEColor.textMuted)
              .rotationEffect(.degrees(open ? 90 : 0))
              .accessibilityHidden(true)
          }
          .padding(.horizontal, ADEKit.inset)
          .frame(maxWidth: .infinity, minHeight: 48, alignment: .leading)
          .contentShape(Rectangle())
        }
        .buttonStyle(ADEKitRowButtonStyle())
        .accessibilityValue(open ? "Open" : "Closed")
        if open {
          VStack(alignment: .leading, spacing: 12) {
            CloudInspectorGrid(facts: facts)
            if !status.recent.isEmpty {
              Text("Recent runs").font(.footnote.weight(.semibold)).foregroundStyle(ADEColor.textPrimary)
              VStack(alignment: .leading, spacing: 6) {
                ForEach(Array(status.recent.prefix(6).enumerated()), id: \.offset) { _, use in
                  HStack(spacing: 8) {
                    Text(cloudIphoneDeviceName(use.device)).font(.footnote).foregroundStyle(ADEColor.textPrimary).lineLimit(1)
                    Spacer(minLength: 6)
                    Text("\(Date(timeIntervalSince1970: use.startedAt / 1000).formatted(date: .abbreviated, time: .shortened)) · \(use.endedAt == nil ? "running, " : "")\(use.minutes) min")
                      .font(.caption)
                      .monospacedDigit()
                      .foregroundStyle(ADEColor.textSecondary)
                      .lineLimit(1)
                  }
                  .accessibilityElement(children: .combine)
                }
              }
            }
          }
          .padding(.horizontal, ADEKit.inset)
          .padding(.bottom, 12)
          .transition(.opacity)
        }
      }
      .adeKitCard(padding: nil)
    }
  }

  private var facts: [CloudInspectorFact] {
    var facts: [CloudInspectorFact] = []
    if let line = cloudIphoneToolchainLine(status.toolchains.first) { facts.append(.init(key: "builds", label: "Builds", value: line)) }
    if !status.abilities.isEmpty { facts.append(.init(key: "can", label: "Can do", value: status.abilities.map(cloudIphoneAbilityWord).joined(separator: ", "))) }
    let lacks = Array(Set(status.lacks + (status.toolchains.first?.lacks ?? []))).sorted()
    if !lacks.isEmpty { facts.append(.init(key: "lacks", label: "Can't do", value: lacks.map(cloudIphoneAbilityWord).joined(separator: ", "))) }
    if let minutes = status.minutes { facts.append(.init(key: "left", label: words.title, value: words.phoneLeft(minutes).text)) }
    return facts
  }
}

#if DEBUG
/// A DEBUG preview's phone screen: a home screen in the dusk palette, so a
/// preview screenshot shows a phone, not an empty black box.
struct CloudIphonePreviewScreen: View {
  private static let tiles: [Color] = [
    CloudBrandColor.violet, CloudBrandColor.rose, CloudBrandColor.lamp, Color(red: 0.25, green: 0.62, blue: 0.95),
    Color(red: 0.30, green: 0.78, blue: 0.55), CloudBrandColor.violetLight, CloudBrandColor.roseLight, Color(red: 0.95, green: 0.55, blue: 0.25),
    Color(red: 0.45, green: 0.45, blue: 0.95), Color(red: 0.2, green: 0.7, blue: 0.7), CloudBrandColor.lampHot, Color(red: 0.85, green: 0.3, blue: 0.5),
  ]

  var body: some View {
    GeometryReader { proxy in
      let side = proxy.size.width / 6
      ZStack {
        LinearGradient(colors: [Color(red: 0.09, green: 0.08, blue: 0.26), Color(red: 0.42, green: 0.14, blue: 0.36)], startPoint: .top, endPoint: .bottom)
        VStack(spacing: side * 0.45) {
          Text("9:41").font(.system(size: side * 0.9, weight: .semibold)).foregroundStyle(.white.opacity(0.92))
          LazyVGrid(columns: Array(repeating: GridItem(.fixed(side), spacing: side * 0.35), count: 4), spacing: side * 0.35) {
            ForEach(Array(Self.tiles.enumerated()), id: \.offset) { _, color in
              RoundedRectangle(cornerRadius: side * 0.24, style: .continuous).fill(color.gradient).frame(width: side, height: side)
            }
          }
          Spacer()
        }
        .padding(.top, side)
      }
    }
    .accessibilityHidden(true)
  }
}
#else
struct CloudIphonePreviewScreen: View {
  var body: some View { Color.black }
}
#endif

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
  default: return "It ended."
  }
}

// MARK: - Tester provider pick

/// "Cloud iPhone provider (testers)": a tester's pick of who runs their ADE
/// Cloud iPhones, Auto (the server's order), NoMac or Revyl. Shown only in
/// ADE's Beta and Debug builds, and only to an account the server sends
/// `phone.providerChoice` to (the iPhone's beta list). The pick is the
/// account's, so it goes to the account server with the account's own
/// sign-in and no machine; the next phone starts there, a running one keeps
/// its own. A refusal shows the server's sentence.
struct CloudPhoneProviderPicker: View {
  let account: CloudPhoneAccount
  let syncService: SyncService
  /// After a save: a page whose account came through a computer reads it again.
  var onSaved: () async -> Void = {}
  /// The pick while it saves, and until the account read shows it.
  @State private var pending: String?
  @State private var saving = false
  @State private var error: String?

  static let choices: [(value: String, title: String)] = [("auto", "Auto"), ("nomac", "NoMac"), ("revyl", "Revyl")]

  /// Only ADE's Beta and Debug builds offer the pick; the App Store build never does.
  static var buildOffersPick: Bool {
    #if ADE_BETA_APP || DEBUG
    true
    #else
    false
    #endif
  }

  static func shows(_ account: CloudPhoneAccount?) -> Bool {
    buildOffersPick && account?.phone?.providerChoice != nil
  }

  private var choice: String { account.phone?.providerChoice ?? "auto" }

  var body: some View {
    VStack(alignment: .leading, spacing: 8) {
      HStack(spacing: 8) {
        Text("Cloud iPhone provider (testers)")
          .font(.system(size: 13, weight: .semibold))
          .foregroundStyle(ADEColor.textPrimary)
          .fixedSize(horizontal: false, vertical: true)
        Spacer(minLength: 0)
        if saving { ProgressView().controlSize(.small) }
      }
      ADEKitSegmented(
        selection: Binding(get: { pending ?? choice }, set: { save($0) }),
        options: Self.choices
      )
      .disabled(saving)
      .accessibilityLabel("Cloud iPhone provider")
      Text("The next phone starts there. A phone that's running keeps its own.")
        .font(.system(size: 12))
        .foregroundStyle(ADEColor.textMuted)
        .fixedSize(horizontal: false, vertical: true)
      if let error {
        Text(error)
          .font(.system(size: 12.5))
          .foregroundStyle(ADEColor.danger)
          .fixedSize(horizontal: false, vertical: true)
      }
    }
    .onChange(of: choice) { _, now in
      if now == pending { pending = nil }
    }
  }

  private func save(_ provider: String) {
    guard !saving, provider != (pending ?? choice) else { return }
    saving = true
    error = nil
    pending = provider
    ADEHaptics.light()
    Task {
      if let failure = await AccountCloudStore.shared.setPhoneProvider(provider, using: syncService) {
        error = failure
        pending = nil
        ADEHaptics.error()
      } else {
        await onSaved()
        if choice == provider { pending = nil }
      }
      saving = false
    }
  }
}

/// The line under the header while the phone starts.
func cloudIphoneStartingLine(_ status: CloudIphoneStatus, now: Date = Date()) -> String {
  if let queueUntil = status.phone?.queueUntil, queueUntil > now.timeIntervalSince1970 * 1000 {
    return "Waiting for a free phone. It starts by \(cloudIphoneTime(queueUntil))."
  }
  return "Starting the \(cloudIphoneDeviceName(status.phone?.device))…"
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
