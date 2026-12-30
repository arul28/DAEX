import Foundation

// Where one kind of device work runs in a chat (`shared/devicePicks.ts`): the
// "Where should iPhone work run?" card's extra facts, the small line that says
// where it runs, and the Change sheet's places. The brain keeps the pick and
// holds every agent to it; the phone only shows it and sends the person's own.

enum WorkDevicePickKind: String, Hashable {
  case ios, android, mac

  /// "iPhone work runs on …".
  var noun: String {
    switch self {
    case .ios: return "iPhone work"
    case .android: return "Android work"
    case .mac: return "Mac app work"
    }
  }

  var symbol: String {
    switch self {
    case .ios: return "iphone"
    case .android: return "smartphone"
    case .mac: return "desktopcomputer"
    }
  }

  var question: String { "Where should \(noun) run?" }
}

/// How far a pick reaches. The nearest one wins.
enum WorkDevicePickScope: String, Hashable {
  case chat, lane, project, everywhere

  var label: String {
    switch self {
    case .chat: return "This chat"
    case .lane: return "This lane"
    case .project: return "This project"
    case .everywhere: return "Everywhere"
    }
  }

  /// "Remember for this lane".
  var phrase: String { self == .everywhere ? "everywhere" : "for \(label.lowercased())" }
}

private func pickText(_ value: Any?) -> String? { nonEmptyTrimmed(value as? String) }

private func pickScopes(_ raw: [String]) -> [WorkDevicePickScope] {
  var seen = Set<WorkDevicePickScope>()
  return raw.compactMap(WorkDevicePickScope.init).filter { seen.insert($0).inserted }
}

// MARK: - The card

/// A new approval starts at this chat, the smallest reach, whatever an older
/// brain suggests; a wider one is the person's own choice. Where a chat can't
/// keep a pick, the brain's default holds.
private func startingScope(_ offered: [WorkDevicePickScope], suggested: String?) -> WorkDevicePickScope? {
  if offered.contains(.chat) { return .chat }
  return suggested.flatMap(WorkDevicePickScope.init).flatMap { offered.contains($0) ? $0 : nil } ?? offered.first
}

/// What the card says beside the places (`ApplePlanCardMetadata.where`).
struct WorkDevicePickCardInfo: Hashable {
  let kind: WorkDevicePickKind
  /// The helper that asks, when it is not this chat's own agent.
  let helper: Bool
  let askerName: String?
  /// What the agent wants it for, in its words.
  let reason: String?
  /// Why it asks again ("The price went up").
  let notice: String?
  let scopes: [WorkDevicePickScope]
  let defaultScope: WorkDevicePickScope

  init?(_ value: Any?) {
    guard let raw = value as? [String: Any],
          let kind = (raw["kind"] as? String).flatMap(WorkDevicePickKind.init) else { return nil }
    let scopes = pickScopes(((raw["scopes"] as? [Any]) ?? []).compactMap { $0 as? String })
    guard let start = startingScope(scopes, suggested: raw["defaultScope"] as? String) else { return nil }
    self.kind = kind
    helper = (raw["helper"] as? Bool) == true
    askerName = pickText(raw["askerName"])
    reason = pickText(raw["reason"])
    notice = pickText(raw["notice"])
    self.scopes = scopes
    defaultScope = start
  }
}

// MARK: - The small line

/// `AdeCardPayload.devicePick`, checked. Nil for any other card.
struct WorkDevicePickFacts: Hashable {
  static let variant = "device_pick"

  let kind: WorkDevicePickKind
  let place: String
  let label: String
  let machineKey: String?
  let platform: String?
  /// Nil: nobody picked, it ran on the one obvious place.
  let scope: WorkDevicePickScope?
  let price: String?
  /// "Use next time": where what starts next runs, while this chat stays where it is.
  let nextLabel: String?
  /// A newer line says where it runs now: this one is a record, without Change.
  let past: Bool

  init?(_ raw: AgentChatAdeCardDevicePick?) {
    guard let raw, let kind = raw.kind.flatMap(WorkDevicePickKind.init),
          let place = nonEmptyTrimmed(raw.place), let label = nonEmptyTrimmed(raw.label) else { return nil }
    self.kind = kind
    self.place = place
    self.label = label
    machineKey = nonEmptyTrimmed(raw.machineKey)
    platform = nonEmptyTrimmed(raw.platform)
    scope = raw.scope.flatMap(WorkDevicePickScope.init)
    price = nonEmptyTrimmed(raw.price)
    nextLabel = nonEmptyTrimmed(raw.next?.label)
    past = raw.past == true
  }

  /// The place as the card's own row, so both draw the same icon.
  var option: WorkApplePlanOption {
    WorkApplePlanOption(
      id: place, label: label, subtitle: "", costKind: "free", costBadge: "", recommended: false,
      requiresSpendConsent: false, machineKey: machineKey, platform: kind == .android ? platform : nil
    )
  }

  /// What the line says after the place: whose pick it is, or what comes next, and its price.
  var said: [String] {
    guard !past else { return [] }
    let whose: String? = nextLabel.map { "next time \($0)" }
      ?? scope.map { $0 == .everywhere ? "your pick everywhere" : "your pick \($0.phrase)" }
    return [whose, price].compactMap { $0 }
  }
}

// MARK: - The Change sheet

/// `chat.getDevicePick` / `chat.setDevicePick`: everything the sheet shows.
struct WorkDevicePickPanel: Decodable, Equatable {
  struct Current: Decodable, Equatable {
    let place: String
    let scope: String?
  }

  struct Place: Decodable, Equatable {
    let id: String
    let label: String
    let subtitle: String?
    let costKind: String?
    let costBadge: String?
    let requiresSpendConsent: Bool?
    let recommended: Bool?
    let unavailable: String?
    let setup: [String]?
    let machineKey: String?
    let platform: String?
    /// What a paid place costs right now, sent back as the price the person said yes to.
    let price: String?
  }

  let question: String?
  let current: Current?
  let places: [Place]
  private let scopes: [String]?
  private let defaultScope: String?

  var offeredScopes: [WorkDevicePickScope] {
    let known = pickScopes(scopes ?? [])
    return known.isEmpty ? [.chat] : known
  }

  /// Changing a saved pick starts at that pick's own reach; a first one starts at this chat.
  var startScope: WorkDevicePickScope {
    let offered = offeredScopes
    if let saved = current?.scope.flatMap(WorkDevicePickScope.init), offered.contains(saved) { return saved }
    return startingScope(offered, suggested: defaultScope) ?? .chat
  }

  var options: [WorkApplePlanOption] {
    places.map { place in
      WorkApplePlanOption(
        id: place.id,
        label: place.label,
        subtitle: place.subtitle ?? "",
        costKind: place.costKind == "free" ? "free" : "credits",
        costBadge: nonEmptyTrimmed(place.costBadge) ?? (place.costKind == "free" ? "Free" : "Uses credits"),
        recommended: place.recommended == true,
        requiresSpendConsent: place.requiresSpendConsent == true,
        unavailable: nonEmptyTrimmed(place.unavailable),
        setup: place.setup ?? [],
        machineKey: nonEmptyTrimmed(place.machineKey),
        platform: nonEmptyTrimmed(place.platform)
      )
    }
  }
}

/// `now` moves this chat and tells its agent; `next` leaves this run where it is.
enum WorkDevicePickWhen: String { case now, next }

@MainActor
extension SyncService {
  func fetchChatDevicePick(sessionId: String, kind: WorkDevicePickKind) async throws -> WorkDevicePickPanel {
    #if DEBUG
    if let panel = WorkDevicePickFixtures.panel { return panel }
    #endif
    return try await devicePickCommand("chat.getDevicePick", sessionId: sessionId, args: ["kind": kind.rawValue])
  }

  /// `confirmedPrice`: the place's `price`. It was shown right above the button, so pressing it was the yes.
  @discardableResult
  func setChatDevicePick(
    sessionId: String,
    kind: WorkDevicePickKind,
    place: String,
    scope: WorkDevicePickScope,
    when: WorkDevicePickWhen,
    confirmedPrice: String?
  ) async throws -> WorkDevicePickPanel {
    var args: [String: Any] = ["kind": kind.rawValue, "place": place, "scope": scope.rawValue, "when": when.rawValue]
    if let confirmedPrice { args["confirmedPrice"] = confirmedPrice }
    return try await devicePickCommand("chat.setDevicePick", sessionId: sessionId, args: args)
  }

  private func devicePickCommand(_ action: String, sessionId: String, args: [String: Any]) async throws -> WorkDevicePickPanel {
    let scope = chatCommandScope(for: sessionId)
    return try await sendDecodableCommand(
      action: action,
      args: args.merging(["sessionId": sessionId]) { _, id in id },
      disconnectOnTimeout: false,
      // Listing the places asks the account and the other computers.
      timeoutNanoseconds: 20 * 1_000_000_000,
      targetProjectId: scope.projectId,
      targetProjectRootPath: scope.rootPath,
      queueWhenOffline: false,
      as: WorkDevicePickPanel.self
    )
  }
}
