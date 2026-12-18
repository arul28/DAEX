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

  static let variant = "apple_phone_link"

  var isExpoGo: Bool { if case .expoGo = target { return true } else { return false } }
  var isSimulator: Bool { if case .simulator = target { return true } else { return false } }

  init?(kind: String?, url: String?, laneId: String?, expiresAt: String?, machineDeviceId: String? = nil) {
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
  }

  init?(_ raw: [String: Any]?) {
    guard let raw else { return nil }
    self.init(kind: raw["kind"] as? String, url: raw["url"] as? String, laneId: raw["laneId"] as? String, expiresAt: raw["expiresAt"] as? String, machineDeviceId: raw["machineDeviceId"] as? String)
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

  @State private var opening = false
  /// Why the last tap didn't open, in plain words.
  @State private var problem: String?
  /// Expo Go itself is missing: offer the App Store.
  @State private var needsExpoGo = false

  private var deviceName: String {
    UIDevice.current.userInterfaceIdiom == .pad ? "iPad" : "iPhone"
  }

  var body: some View {
    // Re-checked each minute, so a link that runs out stops looking tappable.
    TimelineView(.periodic(from: .now, by: 60)) { context in
      // An Expo Go card past its time still taps: the computer renews the
      // preview when it still runs. An install link that ran out is done.
      content(expired: !link.isExpoGo && (link.expiresAt.map { $0 <= context.date } ?? false))
    }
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
            .font(.system(size: 15, weight: .semibold))
            .foregroundStyle(WorkApplePlanInk.ink)
            .oneLine()
          if let subtitle = card.subtitle {
            Text(subtitle)
              .font(.system(size: 13))
              .foregroundStyle(WorkApplePlanInk.ink2)
              .oneLine()
          }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
      }

      Button(action: open) {
        HStack(spacing: 6) {
          if opening { ProgressView().controlSize(.small).tint(.white) }
          Label(
            expired ? "This link has expired" : link.isSimulator ? "Watch on this \(deviceName)" : "Open on this \(deviceName)",
            systemImage: expired ? "clock" : link.isSimulator ? "play.fill" : "iphone.and.arrow.forward"
          )
        }
          .font(.system(size: 15, weight: .semibold))
          .foregroundStyle(expired ? WorkApplePlanInk.offInk : Color.white)
          .frame(maxWidth: .infinity, minHeight: 44)
          .background(expired ? WorkApplePlanInk.offFill : WorkApplePlanInk.violetInk, in: Capsule())
          .contentShape(Capsule())
      }
      .buttonStyle(.plain)
      .disabled(expired || opening || (link.isSimulator && watchSimulator == nil))
      .accessibilityHint(link.isSimulator ? "Opens the Mac’s simulator live in this chat" : link.isExpoGo ? "Opens your app in Expo Go" : "Opens the install link in Safari")

      if expired {
        Text("Ask for a new one in this chat.")
          .font(.system(size: 13))
          .foregroundStyle(WorkApplePlanInk.ink2)
          .oneLine()
      } else if link.isSimulator && watchSimulator == nil {
        Text("Can’t open the simulator here.")
          .font(.system(size: 13))
          .foregroundStyle(WorkApplePlanInk.ink2)
          .oneLine()
      } else if let problem {
        Text(problem)
          .font(.system(size: 13))
          .foregroundStyle(WorkApplePlanInk.warn)
          .oneLine()
      } else if needsExpoGo, let store = URL(string: "https://apps.apple.com/app/id982107779") {
        HStack(spacing: 10) {
          Text("Expo Go isn’t installed.")
            .font(.system(size: 13))
            .foregroundStyle(WorkApplePlanInk.warn)
            .oneLine()
          Link("Get Expo Go", destination: store)
            .font(.system(size: 13, weight: .semibold))
            .foregroundStyle(WorkApplePlanInk.live)
        }
      }
    }
    .padding(16)
    .background(WorkApplePlanInk.surface, in: RoundedRectangle(cornerRadius: 18, style: .continuous))
    .overlay(RoundedRectangle(cornerRadius: 18, style: .continuous).strokeBorder(WorkApplePlanInk.hair2, lineWidth: 1))
    .accessibilityElement(children: .contain)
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
