import SwiftUI
import UIKit

// "Open on this iPhone": the card a computer posts into the chat when an agent
// finishes an install link or a phone Expo preview (`ade_card`, variant
// `apple_phone_link`, `AdeCardPhoneLink` in `shared/adeCard.ts`). An install
// link opens in Safari; an Expo preview opens in Expo Go; an app on the
// Mac's simulator opens the chat's live simulator tool. One tap.

/// What the card opens. An install link carries its https URL. An Expo
/// preview carries only its lane: the exp:// link holds an access token, so it
/// never sits in the transcript; the phone asks the computer for it on tap.
struct WorkApplePhoneLink: Hashable {
  enum Target: Hashable {
    case installLink(URL)
    case expoGo(laneId: String)
    /// The app runs on the lane's simulator: open the chat's live stream.
    case simulator(laneId: String)
  }

  let target: Target
  let expiresAt: Date?
  /// The fleet key (`machine:<device id>`) of the computer running an Expo
  /// preview. A tap asks that computer, even when the chat lives on another.
  var machineKey: String? = nil
  /// Optional short app version for an install link (e.g. "1.2").
  var version: String? = nil

  static let variant = "apple_phone_link"

  var installURL: URL? { if case .installLink(let url) = target { return url } else { return nil } }
  var isExpoGo: Bool { if case .expoGo = target { return true } else { return false } }
  var isSimulator: Bool { if case .simulator = target { return true } else { return false } }

  /// Clean host + path for display ("appdrop.app/d/abc123"), without scheme or trailing slash.
  var displayLink: String? {
    guard let raw = installURL?.absoluteString else { return nil }
    var cleaned = raw.replacingOccurrences(of: #"^https?://"#, with: "", options: [.regularExpression, .caseInsensitive])
    while cleaned.hasSuffix("/") { cleaned.removeLast() }
    return cleaned.isEmpty ? nil : cleaned
  }

  /// Human-readable version label ("v1.2"), or nil when absent.
  var displayVersion: String? {
    guard let raw = version else { return nil }
    if let first = raw.first, first.isASCII && first.isNumber { return "v\(raw)" }
    return raw
  }

  private static func sanitizeVersion(_ raw: String?) -> String? {
    guard let raw else { return nil }
    let cleaned = String(raw.unicodeScalars.map { CharacterSet.controlCharacters.contains($0) ? " " : Character($0) })
      .split(whereSeparator: \.isWhitespace)
      .joined(separator: " ")
    guard !cleaned.isEmpty,
          cleaned.range(of: #"\$\([^)]+\)|\$\{[^}]+\}"#, options: .regularExpression) == nil
    else { return nil }
    return cleaned.count > 24 ? String(cleaned.prefix(24)).trimmingCharacters(in: .whitespaces) : cleaned
  }

  init?(kind: String?, url: String?, laneId: String?, expiresAt: String?, machineDeviceId: String? = nil, version: String? = nil) {
    switch kind {
    case "install_link":
      guard let raw = url?.trimmingCharacters(in: .whitespacesAndNewlines),
            let url = URL(string: raw),
            url.scheme?.lowercased() == "https",
            url.host?.isEmpty == false
      else { return nil }
      target = .installLink(url)
    case "expo_go":
      guard let lane = laneId?.trimmingCharacters(in: .whitespacesAndNewlines), !lane.isEmpty else { return nil }
      target = .expoGo(laneId: lane)
    case "simulator":
      guard let lane = laneId?.trimmingCharacters(in: .whitespacesAndNewlines), !lane.isEmpty else { return nil }
      target = .simulator(laneId: lane)
    default:
      return nil
    }
    self.expiresAt = expiresAt.flatMap(Self.date)
    let device = machineDeviceId?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    self.machineKey = device.isEmpty ? nil : HiddenMachineStore.fleetKey(deviceId: device)
    self.version = Self.sanitizeVersion(version)
  }

  init?(_ raw: [String: Any]?) {
    guard let raw else { return nil }
    self.init(
      kind: raw["kind"] as? String,
      url: raw["url"] as? String,
      laneId: raw["laneId"] as? String,
      expiresAt: raw["expiresAt"] as? String,
      machineDeviceId: raw["machineDeviceId"] as? String,
      version: raw["version"] as? String
    )
  }

  private static func date(_ text: String) -> Date? {
    let precise = ISO8601DateFormatter()
    precise.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    return precise.date(from: text) ?? ISO8601DateFormatter().date(from: text)
  }
}

struct WorkApplePhoneLinkCard: View {
  let card: WorkAdeCardModel
  let link: WorkApplePhoneLink
  /// The chat it sits in, so an Expo tap asks the chat's own computer.
  var sessionId: String? = nil
  /// Opens a lane's simulator live in this chat; nil where the chat has no tools.
  @Environment(\.workWatchSimulator) private var watchSimulator
  @Environment(\.dynamicTypeSize) private var dynamicTypeSize
  @Environment(\.colorScheme) private var colorScheme

  @State private var opening = false
  /// Why the last tap didn't open, in plain words.
  @State private var problem: String?
  /// Expo Go itself is missing: offer the App Store.
  @State private var needsExpoGo = false
  /// First-time AppDrop setup guide popover for install links.
  @State private var setupTipOpen = false
  /// Brief "Copied" confirmation on the install link bar.
  @State private var copiedLink = false
  @State private var copyResetTask: Task<Void, Never>?

  /// One-time AppDrop steps behind `?`, matching desktop's install card.
  private static let installSetupSteps = [
    "Works best in Safari.",
    "First time, turn on Developer Mode.",
    "That needs one restart.",
    "Add AppDrop’s VPN profile when asked.",
    "It’s only used to install the app.",
    "Any Apple ID works.",
    "A free one needs a refresh every 7 days.",
  ]

  private var deviceName: String {
    UIDevice.current.userInterfaceIdiom == .pad ? "iPad" : "iPhone"
  }

  private func font(_ size: CGFloat, _ weight: Font.Weight = .regular) -> Font {
    let clamped = min(dynamicTypeSize, .accessibility2)
    let traits = UITraitCollection(preferredContentSizeCategory: UIContentSizeCategory(clamped))
    return .system(size: UIFontMetrics(forTextStyle: .body).scaledValue(for: size, compatibleWith: traits), weight: weight)
  }

  var body: some View {
    // Re-checked each minute, so a link that runs out stops looking tappable.
    TimelineView(.periodic(from: .now, by: 60)) { context in
      // An Expo Go card past its time still taps: the computer renews the
      // preview when it still runs. An install link that ran out is done.
      content(expired: !link.isExpoGo && (link.expiresAt.map { $0 <= context.date } ?? false))
    }
    .onDisappear { copyResetTask?.cancel() }
  }

  private func content(expired: Bool) -> some View {
    VStack(alignment: .leading, spacing: 12) {
      HStack(alignment: .center, spacing: 12) {
        // The same tile the plan card drew for this choice.
        WorkApplePlanTile(option: WorkApplePlanOption(
          id: link.isSimulator ? "watch-in-mobile" : link.isExpoGo ? "expo-go" : "appdrop",
          label: "", subtitle: "", costKind: "free", costBadge: "",
          recommended: false, requiresSpendConsent: false
        ))
        VStack(alignment: .leading, spacing: 3) {
          Text(card.title)
            .font(font(15, .semibold))
            .foregroundStyle(WorkApplePlanInk.ink)
            .oneLine()
          if link.installURL != nil {
            if expired {
              Text("This install link is no longer active.")
                .font(font(13))
                .foregroundStyle(WorkApplePlanInk.ink2)
                .oneLine()
            } else {
              installSubtitleLine
            }
          } else if let subtitle = card.subtitle {
            Text(subtitle)
              .font(font(13))
              .foregroundStyle(WorkApplePlanInk.ink2)
              .oneLine()
          }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
      }

      if !expired, let installURL = link.installURL, let displayLink = link.displayLink {
        installLinkRow(url: installURL, displayLink: displayLink)
      }

      if !expired, let installURL = link.installURL {
        ViewThatFits(in: .horizontal) {
          HStack(spacing: 8) {
            primaryActionButton(expired: false)
            shareActionButton(url: installURL, fill: false)
          }
          VStack(spacing: 8) {
            primaryActionButton(expired: false)
            shareActionButton(url: installURL, fill: true)
          }
        }
      } else {
        primaryActionButton(expired: expired)
      }

      if expired {
        Text("Ask for a new one in this chat.")
          .font(font(13))
          .foregroundStyle(WorkApplePlanInk.ink2)
          .oneLine()
      } else if link.isSimulator && watchSimulator == nil {
        Text("Can’t open the simulator here.")
          .font(font(13))
          .foregroundStyle(WorkApplePlanInk.ink2)
          .oneLine()
      } else if let problem {
        Text(problem)
          .font(font(13))
          .foregroundStyle(WorkApplePlanInk.warn)
          .oneLine()
      } else if needsExpoGo, let store = URL(string: "https://apps.apple.com/app/id982107779") {
        HStack(spacing: 10) {
          Text("Expo Go isn’t installed.")
            .font(font(13))
            .foregroundStyle(WorkApplePlanInk.warn)
            .oneLine()
          Link("Get Expo Go", destination: store)
            .font(font(13, .semibold))
            .foregroundStyle(WorkApplePlanInk.live)
        }
      }
    }
    .padding(16)
    .background(WorkApplePlanInk.surface, in: RoundedRectangle(cornerRadius: 18, style: .continuous))
    .overlay(RoundedRectangle(cornerRadius: 18, style: .continuous).strokeBorder(WorkApplePlanInk.hair2, lineWidth: 1))
    .accessibilityElement(children: .contain)
    .onChange(of: expired) { _, isExpired in
      if isExpired { setupTipOpen = false }
    }
    .dynamicTypeSize(...DynamicTypeSize.accessibility2)
  }

  private var installSubtitleLine: some View {
    let text = Text("Opens in your browser to install.")
      .font(font(13))
      .foregroundStyle(WorkApplePlanInk.ink2)
    return ViewThatFits(in: .horizontal) {
      HStack(spacing: 6) {
        text.fixedSize()
        installSetupTipButton
      }
      HStack(spacing: 6) {
        text.oneLine()
        installSetupTipButton
      }
    }
  }

  private var installSetupTipButton: some View {
    Button {
      ADEHaptics.light()
      setupTipOpen.toggle()
    } label: {
      Image(systemName: "questionmark")
        .font(.system(size: 9.5, weight: .heavy))
        .foregroundStyle(setupTipOpen ? WorkPromptCard.mainInk(colorScheme).label : WorkApplePlanInk.ink2)
        .frame(width: 18, height: 18)
        .background(setupTipOpen ? WorkPromptCard.mainInk(colorScheme).fill : WorkApplePlanInk.hair2, in: Circle())
        .padding(4)
        .contentShape(Rectangle())
        .padding(-4)
    }
    .buttonStyle(.plain)
    .accessibilityLabel("First-time install steps")
    .popover(
      isPresented: $setupTipOpen,
      attachmentAnchor: .rect(.bounds),
      arrowEdge: .top
    ) {
      VStack(alignment: .leading, spacing: 8) {
        ForEach(Array(Self.installSetupSteps.enumerated()), id: \.offset) { _, step in
          HStack(alignment: .firstTextBaseline, spacing: 8) {
            Text("•").foregroundStyle(WorkApplePlanInk.ink3)
            Text(step)
              .foregroundStyle(WorkApplePlanInk.ink2)
              .fixedSize(horizontal: false, vertical: true)
          }
          .font(font(13.5))
        }
      }
      .padding(16)
      .frame(idealWidth: 320, maxWidth: 340, alignment: .leading)
      .presentationCompactAdaptation(.popover)
      .presentationBackground(WorkApplePlanInk.popover)
    }
  }

  private func installLinkRow(url: URL, displayLink: String) -> some View {
    HStack(spacing: 8) {
      HStack(spacing: 5) {
        Text(displayLink)
          .font(font(12.5, .medium))
          .foregroundStyle(WorkApplePlanInk.ink2)
          .lineLimit(1)
          .truncationMode(.middle)
        if let version = link.displayVersion {
          Text("· \(version)")
            .font(font(12.5))
            .foregroundStyle(WorkApplePlanInk.ink3)
            .lineLimit(1)
            .truncationMode(.tail)
            .layoutPriority(0)
        }
      }
      .frame(maxWidth: .infinity, alignment: .leading)

      Button {
        copyInstallLink(url)
      } label: {
        HStack(spacing: 4) {
          Image(systemName: copiedLink ? "checkmark" : "doc.on.doc")
            .font(font(11.5, .semibold))
          Text(copiedLink ? "Copied" : "Copy")
            .font(font(12.5, .semibold))
        }
        .foregroundStyle(copiedLink ? WorkApplePlanInk.live : WorkApplePlanInk.ink2)
        .padding(.horizontal, 8)
        .frame(minHeight: 34)
        .contentShape(Rectangle())
        .fixedSize()
      }
      .buttonStyle(.plain)
      .accessibilityLabel(copiedLink ? "Copied install link" : "Copy install link")
    }
    .padding(.leading, 12)
    .padding(.trailing, 4)
    .padding(.vertical, 3)
    .background(WorkApplePlanInk.group, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
    .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).strokeBorder(WorkApplePlanInk.hair, lineWidth: 1))
  }

  private func primaryActionButton(expired: Bool) -> some View {
    let title: String
    let symbol: String
    if expired {
      title = "This link has expired"
      symbol = "clock"
    } else {
      switch link.target {
      case .simulator:
        title = "Watch on this \(deviceName)"
        symbol = "play.fill"
      case .installLink:
        title = "Open install link"
        symbol = "arrow.up.right.square"
      case .expoGo:
        title = "Open on this \(deviceName)"
        symbol = "iphone.and.arrow.forward"
      }
    }
    return Button(action: open) {
      HStack(spacing: 6) {
        if opening { ProgressView().controlSize(.small).tint(.white) }
        Label(title, systemImage: symbol)
          .lineLimit(1)
          .minimumScaleFactor(0.85)
      }
      .font(font(15, .semibold))
      .foregroundStyle(expired ? WorkApplePlanInk.offInk : WorkPromptCard.mainInk(colorScheme).label)
      .padding(.horizontal, 16)
      .frame(maxWidth: .infinity, minHeight: 44)
      .background(expired ? WorkApplePlanInk.offFill : WorkPromptCard.mainInk(colorScheme).fill, in: Capsule())
      .contentShape(Capsule())
    }
    .buttonStyle(.plain)
    .disabled(expired || opening || (link.isSimulator && watchSimulator == nil))
    .accessibilityHint(link.isSimulator ? "Opens the Mac’s simulator live in this chat" : link.isExpoGo ? "Opens your app in Expo Go" : "Opens the install link in your browser")
  }

  private func shareActionButton(url: URL, fill: Bool) -> some View {
    ShareLink(item: url) {
      HStack(spacing: 5) {
        Image(systemName: "square.and.arrow.up")
          .font(font(14, .semibold))
        Text("Share")
          .lineLimit(1)
      }
      .font(font(15, .semibold))
      .foregroundStyle(WorkApplePlanInk.ink)
      .padding(.horizontal, 16)
      .frame(maxWidth: fill ? .infinity : nil, minHeight: 44)
      .overlay(Capsule().strokeBorder(WorkApplePlanInk.hair2, lineWidth: 1))
      .contentShape(Capsule())
      .fixedSize(horizontal: !fill, vertical: false)
    }
    .buttonStyle(.plain)
    .accessibilityLabel("Share install link")
  }

  private func copyInstallLink(_ url: URL) {
    UIPasteboard.general.string = url.absoluteString
    ADEHaptics.light()
    copiedLink = true
    copyResetTask?.cancel()
    copyResetTask = Task { @MainActor in
      // Expected cancellation when the user taps Copy again or leaves the chat.
      try? await Task.sleep(for: .milliseconds(1800))
      guard !Task.isCancelled else { return }
      copiedLink = false
    }
  }

  private func open() {
    guard !opening else { return }
    // The stream is the chat's own simulator tool: no link, nothing to fetch.
    // The card's own lane, routed to the chat's computer: a saved device
    // choice (another Mac, the Cloud iPhone) never replaces it.
    if case .simulator(let laneId) = link.target {
      ADEHaptics.light()
      watchSimulator?(routedLaneId(laneId))
      return
    }
    ADEHaptics.light()
    problem = nil
    needsExpoGo = false
    opening = true
    Task { @MainActor in
      defer { opening = false }
      switch link.target {
      case .installLink(let url):
        if !(await UIApplication.shared.open(url)) { problem = "Couldn’t open the link. Try again." }
      case .expoGo(let laneId):
        guard let url = await expoUrl(laneId: routedLaneId(laneId)) else { return }
        if !(await UIApplication.shared.open(url)) { needsExpoGo = true }
      case .simulator:
        break
      }
    }
  }

  /// The computer running the preview when the card names it, else the chat's:
  /// a chat another computer serves has that computer's lane, never a lane of
  /// the focused computer with the same id.
  private func routedLaneId(_ laneId: String) -> String {
    if workParseRemoteLaneId(laneId) != nil { return laneId }
    if let machineKey = link.machineKey {
      return machineKey == SyncService.shared?.focusedMachineKey ? laneId : workRemoteLaneId(machineKey: machineKey, laneId: laneId)
    }
    guard let sessionId, let machineKey = SyncService.shared?.remoteChatMachineKey(sessionId: sessionId) else { return laneId }
    return workRemoteLaneId(machineKey: machineKey, laneId: laneId)
  }

  /// The lane's live Expo link, from the computer (`apple.previewLink`, the
  /// tools drawer's call). A link that ran out is renewed once when it can be.
  private func expoUrl(laneId: String) async -> URL? {
    guard let sync = SyncService.shared else {
      problem = "Connect to your computer first."
      return nil
    }
    func current() async throws -> URL? {
      let raw = try await sync.fetchApplePreviewLinks(laneId: laneId).expUrl?.trimmingCharacters(in: .whitespacesAndNewlines)
      guard let raw, let url = URL(string: raw), ["exp", "exps"].contains(url.scheme?.lowercased() ?? "") else { return nil }
      return url
    }
    do {
      if let url = try await current() { return url }
      if sync.supportsApplePreviewSend(laneId: laneId) {
        let sent = try await sync.sendApplePreviewToPhone(laneId: laneId, previewId: nil)
        if sent.ready, let url = try await current() { return url }
        if !sent.ready, let message = sent.message, !message.isEmpty {
          // The computer's longer words for a stopped preview, in one short line.
          problem = message.localizedCaseInsensitiveContains("no app preview") ? "Preview ended. Ask to restart it." : message
          return nil
        }
      }
      problem = "Preview ended. Ask to restart it."
      return nil
    } catch {
      // An older computer's long refusal, in one short line.
      let message = error.localizedDescription
      problem = message.localizedCaseInsensitiveContains("newer") ? "Update \(Brand.name) on your computer." : message
      return nil
    }
  }
}

private struct WorkWatchSimulatorKey: EnvironmentKey {
  static let defaultValue: ((String) -> Void)? = nil
}

extension EnvironmentValues {
  /// Opens the named lane's simulator live, beside or over the thread (the chat screen sets it).
  var workWatchSimulator: ((String) -> Void)? {
    get { self[WorkWatchSimulatorKey.self] }
    set { self[WorkWatchSimulatorKey.self] = newValue }
  }
}
