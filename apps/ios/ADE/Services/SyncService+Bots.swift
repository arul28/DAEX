import CryptoKit
import Foundation
import os
import SwiftUI
import UIKit

// DAEX Scouts (`bot` in code) on the iPhone.
//
// - The registry is account data: rows `bots.<part>.<id>` in scope `all` of
//   the account settings store (push relay), the same rows the desktop, the
//   brain and the web client read (`apps/desktop/src/shared/botRegistry.ts`).
//   Reads and writes are account calls: no pin, no machine woken.
// - Everything else about a scout (its chat, memory, state) lives on its home
//   only. Every call goes there through `bots.call` (runtime-scoped sync),
//   never to the selected project's machine (CLAUDE.md, "Built for remote
//   machines"). A DAEX Cloud home never reads as asleep or offline: a plain
//   send to a resting one goes to the account's queue, which wakes it.
// - The list reads on appear, on coming to the front and after this phone's
//   own writes. No poll and no timer.

// MARK: - Registry types (desktop `shared/types/bots.ts`)

enum BotKind: String, Codable, Hashable {
  case cto
  case bot
}

enum BotRegistryPart: String, CaseIterable {
  case bot, deleted, project, home, brain, mute, status, read
}

/// Who made a scout.
enum BotCreatedBy: Hashable {
  case person
  case bot(botId: String)

  var json: [String: Any] {
    switch self {
    case .person: return ["kind": "person"]
    case .bot(let botId): return ["kind": "bot", "botId": botId]
    }
  }
}

/// `bots.bot.<id>`: the scout itself.
struct BotRecord: Hashable {
  var id: String
  var kind: BotKind
  var name: String
  var look: BotLook
  var personality: String?
  var createdAt: String
  var createdBy: BotCreatedBy
  var deletedAt: String?

  var json: [String: Any] {
    var out: [String: Any] = [
      "v": 1,
      "id": id,
      "kind": kind.rawValue,
      "name": name,
      "look": look.record,
      "createdAt": createdAt,
      "createdBy": createdBy.json,
    ]
    if let personality { out["personality"] = personality }
    if let deletedAt { out["deletedAt"] = deletedAt }
    return out
  }
}

/// Where a scout lives (`BotHome`).
enum BotHome: Hashable {
  case machine(deviceId: String, name: String, hostname: String?, chosenAt: String)
  /// `sizeId`: the key of the size the person picked for its computer (`cloudSizeKey`); nil is Small.
  case cloud(instanceId: String?, deviceId: String?, machineKey: String?, name: String?, sizeId: String? = nil, chosenAt: String)

  var isCloud: Bool {
    if case .cloud = self { return true }
    return false
  }

  var chosenAt: String {
    switch self {
    case .machine(_, _, _, let chosenAt), .cloud(_, _, _, _, _, let chosenAt): return chosenAt
    }
  }

  var json: [String: Any] {
    switch self {
    case let .machine(deviceId, name, hostname, chosenAt):
      var out: [String: Any] = ["kind": "machine", "deviceId": deviceId, "name": name, "chosenAt": chosenAt]
      if let hostname { out["hostname"] = hostname }
      return out
    case let .cloud(instanceId, deviceId, machineKey, name, sizeId, chosenAt):
      var out: [String: Any] = [
        "kind": "cloud",
        "instanceId": instanceId as Any? ?? NSNull(),
        "deviceId": deviceId as Any? ?? NSNull(),
        "machineKey": machineKey as Any? ?? NSNull(),
        "chosenAt": chosenAt,
      ]
      if let name { out["name"] = name }
      // A size with no tier goes with its nearest one, for an app that reads only tiers.
      var size = cloudSizeFields(sizeId, in: [], orNearest: true)
      // A shape id this app can't read is kept as it is: the launch asks the catalog for it.
      if size.isEmpty, let sizeId { size["shapeId"] = sizeId }
      out.merge(size) { _, picked in picked }
      return out
    }
  }

  /// The size its DAEX Cloud computer starts at; nil for a home on a person's computer.
  var cloudSizeId: String? {
    guard case let .cloud(_, _, _, _, sizeId, _) = self else { return nil }
    return sizeId ?? cloudDefaultStartSizeId
  }

  /// A DAEX Cloud home whose computer isn't made yet: the first message makes it.
  var isUnmadeCloud: Bool {
    guard case let .cloud(instanceId, deviceId, machineKey, _, _, _) = self else { return false }
    return nonEmptyTrimmed(instanceId) == nil && nonEmptyTrimmed(deviceId) == nil && nonEmptyTrimmed(machineKey) == nil
  }
}

/// The scout's project note: the default repository for "start a lane".
struct BotProjectNote: Hashable {
  var origin: String?
  var name: String
  var localDeviceId: String??
  /// A project's CTO only: every address of a renamed repository (`BotProjectNote.addresses`).
  var addresses: [String] = []
  /// When it was made the project's main scout; `.some(nil)`: turned off. Absent: a CTO is main, another scout isn't.
  var mainAt: String??

  var json: [String: Any] {
    var out: [String: Any] = ["origin": origin as Any? ?? NSNull(), "name": name]
    if let localDeviceId { out["localDeviceId"] = localDeviceId as Any? ?? NSNull() }
    if !addresses.isEmpty { out["addresses"] = addresses }
    if let mainAt { out["mainAt"] = mainAt as Any? ?? NSNull() }
    return out
  }
}

struct BotBrain: Hashable {
  var modelId: String?
  var reasoningEffort: String?
  /// The person chose the home's default API key for this native Claude or
  /// Codex model. Only `true` is ever stored; nil runs on the subscription.
  var useApiKey: Bool? = nil

  var json: [String: Any] {
    var out: [String: Any] = ["modelId": modelId as Any? ?? NSNull(), "reasoningEffort": reasoningEffort as Any? ?? NSNull()]
    if useApiKey == true { out["useApiKey"] = true }
    return out
  }
}

/// The two providers whose own models run on a subscription or the default API
/// key. The raw value is also the account sign-in's id.
enum BotNativeProvider: String {
  case claude, codex

  var keyVendor: String { self == .claude ? "Anthropic" : "OpenAI" }
  var subscription: String { self == .claude ? "Claude" : "ChatGPT" }
}

/// What a scout's model may run on when its home is DAEX Cloud: the Claude or
/// ChatGPT subscription, or the API key the person picked. While the account
/// server's switch for that subscription is off, only the key or another model.
enum BotCloudRoute: Equatable {
  /// Not a native Claude or Codex model, or none picked.
  case open
  /// The subscription runs it. Its sign-in may still be missing.
  case onPlan(CloudPlanProvider)
  /// The person chose the API key and it works there.
  case onKey(BotNativeProvider)
  /// A working key is there, and the person hasn't chosen it.
  case offersKey(BotNativeProvider)
  /// No key can run it: missing, rejected, or not known.
  case blocked(BotNativeProvider, CloudSignInKeyState)

  init(_ brain: BotBrain?, planOn: (CloudPlanProvider) -> Bool, keyState: (BotNativeProvider) -> CloudSignInKeyState) {
    guard let brain, let provider = BotRegistry.nativeProvider(modelId: brain.modelId) else {
      self = .open
      return
    }
    if brain.useApiKey != true, let plan = CloudPlanProvider(rawValue: provider.rawValue), planOn(plan) {
      self = .onPlan(plan)
      return
    }
    switch keyState(provider) {
    case .automatic, .explicit: self = brain.useApiKey == true ? .onKey(provider) : .offersKey(provider)
    case .rejected: self = .blocked(provider, .rejected)
    case .absent: self = .blocked(provider, .absent)
    case .unknown: self = .blocked(provider, .unknown)
    }
  }

  /// Why the scout can't live on DAEX Cloud with this model, or nil when it can.
  var refusal: String? {
    switch self {
    case .open, .onPlan, .onKey: return nil
    case .offersKey(let provider):
      return "\(Brand.botsTabLabel) on \(Brand.cloudName) can't use a \(provider.subscription) subscription. Use your \(provider.keyVendor) API key, billed separately, or pick another model."
    case .blocked(let provider, .rejected):
      return "\(provider.keyVendor) rejected your API key. Replace it in Provider settings or pick another model."
    case .blocked(let provider, .unknown):
      return "Couldn't check your \(provider.keyVendor) API key. Try again or pick another model."
    case .blocked(let provider, _):
      return "This needs an \(provider.keyVendor) API key on \(Brand.cloudName). Add one in Provider settings or pick another model."
    }
  }

  var keyUnknown: Bool {
    if case .blocked(_, .unknown) = self { return true }
    return false
  }
}

/// A registry write refused by `BotCloudRoute`, before any row was written.
struct BotCloudRouteRefusal: LocalizedError {
  let route: BotCloudRoute
  var errorDescription: String? { route.refusal }
}

/// The account's DAEX Cloud keys and subscriptions, as the scout screens and
/// writes read them: whether one works, never the key.
@MainActor
enum BotCloudKeys {
  static func state(_ provider: BotNativeProvider) -> CloudSignInKeyState {
    #if DEBUG
    if let fixture { return fixture }
    #endif
    let store = AccountCloudLaunchStore.shared
    guard store.hasCurrentAccountSignIns else { return .unknown }
    return store.accountSignIns?.launchKeyState(provider.rawValue) ?? .unknown
  }

  /// Whether the subscription's switch is on for this account (fails closed until a current, non-unknown read lands).
  static func planOn(_ plan: CloudPlanProvider) -> Bool {
    #if DEBUG
    if fixture != nil { return false }
    #endif
    let store = AccountCloudLaunchStore.shared
    guard store.hasCurrentAccountSignIns, store.accountSignIns?.unknown == false else { return false }
    return CloudPlan.isOn(plan.rawValue)
  }

  static func route(_ brain: BotBrain?) -> BotCloudRoute { BotCloudRoute(brain, planOn: { planOn($0) }, keyState: { state($0) }) }

  /// `again`: also when an answer is held, which another device may have made old.
  static func load(again: Bool = false) async {
    #if DEBUG
    if fixture != nil { return }
    #endif
    if again { AccountCloudLaunchStore.shared.signInsMayHaveChanged() }
    guard let sync = SyncService.shared else { return }
    await AccountCloudLaunchStore.shared.loadCatalogIfNeeded(using: sync)
  }

  #if DEBUG
  /// Preview screens: `-scoutKey <eligible|on|missing|rejected|unknown>` stands for the account's answer.
  static let fixtureName: String? = ADEPreviewScreen.requested == nil ? nil : UserDefaults.standard.string(forKey: "scoutKey")
  private static let fixture: CloudSignInKeyState? = fixtureName.map { name in
    switch name {
    case "eligible", "on": return .explicit
    case "rejected": return .rejected
    case "missing": return .absent
    default: return .unknown
    }
  }
  #endif
}

/// `bots.status.<id>`, written by the home brain only.
struct BotStatus: Hashable {
  var homeDeviceId: String
  var sessionId: String?
  var lastReplySeq: Int
  var lastReplyAt: String?
  var needsYou: Bool
  var needsYouSince: String?
  var working: Bool
  var updatedAt: String
  /// What it is doing, in one plain line (at most 80 characters), while it works.
  var activity: String? = nil
  /// Its home can text for it. Older homes write none: texting isn't offered there.
  var texts = false
}

/// A scout as every list shows it.
struct BotSummary: Identifiable, Hashable {
  var record: BotRecord
  var project: BotProjectNote?
  var home: BotHome?
  var brain: BotBrain?
  var muted: Bool
  var status: BotStatus?
  var readSeq: Int

  var id: String { record.id }
  var name: String { record.name }
  var look: BotLook { record.look }
  var kind: BotKind { record.kind }

  /// The two badges. Mute silences unread (and sound and push), never "needs you".
  var badges: (needsYou: Bool, unread: Bool) {
    (status?.needsYou == true, !muted && (status?.lastReplySeq ?? 0) > readSeq)
  }
}

enum BotRowSkipReason: String {
  case unknownPart = "unknown_part"
  case badId = "bad_id"
  case unreadable
  case idMismatch = "id_mismatch"
  case noBot = "no_bot"
  case deleted
}

struct BotRowSkip: Hashable {
  let key: String
  let reason: BotRowSkipReason
}

/// One of the account's groups (`bots.groups`): scouts (and plain chats, on
/// machines that show them) the person filed together, in order.
struct BotGroup: Hashable {
  var id: String
  var name: String
  var collapsed: Bool
  var members: [String]
}

struct BotRegistryParse {
  var bots: [BotSummary] = []
  /// `project`: a deleted CTO's, whose addresses still name one repository.
  var deleted: [(id: String, deletedAt: String, project: BotProjectNote?)] = []
  var skipped: [BotRowSkip] = []
  /// The account's pins (`bots.pins`), in order: scout ids and
  /// `chat:<machineKey>:<sessionId>`, without scouts that are gone.
  var pins: [String] = []
  /// The account's groups (`bots.groups`), in order, with scouts that are
  /// gone dropped from their members (read-only on the phone).
  var groups: [BotGroup] = []
  /// CTO ids that stand for another live CTO: a renamed repository has one (`BotRegistryParse.merged`).
  var merged: [String: String] = [:]

  func isDeleted(_ id: String) -> Bool { deleted.contains { $0.id == (merged[id] ?? id) } }
}

extension BotRegistryParse: Equatable {
  // Written out for the tuples of `deleted`.
  static func == (lhs: BotRegistryParse, rhs: BotRegistryParse) -> Bool {
    lhs.bots == rhs.bots
      && lhs.skipped == rhs.skipped
      && lhs.pins == rhs.pins
      && lhs.groups == rhs.groups
      && lhs.merged == rhs.merged
      && lhs.deleted.elementsEqual(rhs.deleted) { $0 == $1 }
  }
}

/// One account settings row, as the relay returns it.
struct BotRegistryRowInput {
  var scope: String
  var key: String
  var value: Any?
  var updatedAt: String?
  var deleted: Bool = false
}

/// One registry write: a part, a scout and that part's JSON value.
struct BotRegistryWrite {
  var part: BotRegistryPart
  var botId: String
  var value: Any
}

/// One account settings row to write.
struct BotRegistryRowWrite {
  var scope: String
  var key: String
  var value: Any
}

struct BotRegistryRefusal: LocalizedError {
  let message: String
  var errorDescription: String? { message }
}

// MARK: - Registry rules (desktop `shared/botRegistry.ts`, `botRegistryWrites.ts`)

enum BotRegistry {
  static let keyPrefix = "bots."
  static let scope = "all"
  static let maxPerAccount = 50
  static let nameMaxChars = 60
  static let personalities: Set<String> = ["focused", "friendly", "playful"]
  private static let idPattern = try! NSRegularExpression(pattern: "^(?:cto_[a-z2-7]{20}|bot_[a-z2-7]{26})$")
  private static let base32Alphabet = Array("abcdefghijklmnopqrstuvwxyz234567")

  static func settingKey(_ part: BotRegistryPart, _ id: String) -> String { "\(keyPrefix)\(part.rawValue).\(id)" }

  // MARK: Pins (desktop `BOT_PINS_SETTING_KEY`, `botChatPinId`, `parseBotPinId`, `parseBotPins`)

  /// The account's pins row: one key, not a part of one scout.
  static let pinsKey = "\(keyPrefix)pins"
  static let maxPins = 20
  /// The account's groups row: one key, not a part of one scout.
  static let groupsKey = "\(keyPrefix)groups"
  static let maxGroups = 30
  static let groupNameMaxChars = 36
  static let maxGroupMembers = 200
  private static let groupIdPattern = try! NSRegularExpression(pattern: "^grp_[a-z0-9]{8,32}$")
  private static let chatPinPrefix = "chat:"
  private static let pinPartMax = 200

  private static func hasSpace(_ text: String) -> Bool {
    text.unicodeScalars.contains { CharacterSet.whitespacesAndNewlines.contains($0) }
  }

  private static func isPinPart(_ text: String) -> Bool {
    !text.isEmpty && text.utf16.count <= pinPartMax && !hasSpace(text) && !text.contains(":")
  }

  /// A plain chat's pin id: `chat:<machineKey>:<sessionId>`, where the machine
  /// key is the account directory's key for the chat's machine; nil when
  /// either part can't be one.
  static func chatPinId(machineKey: String?, sessionId: String?) -> String? {
    let key = machineKey?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    let id = sessionId?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    guard isPinPart(key), !id.isEmpty, id.utf16.count <= pinPartMax, !hasSpace(id) else { return nil }
    return "\(chatPinPrefix)\(key):\(id)"
  }

  /// Whether this build can read a pin id: a scout id or a plain chat's.
  static func isPinId(_ value: Any?) -> Bool {
    guard let text = value as? String else { return false }
    if isBotId(text) { return true }
    guard text.hasPrefix(chatPinPrefix) else { return false }
    let rest = text.dropFirst(chatPinPrefix.count)
    guard let colon = rest.firstIndex(of: ":"), colon > rest.startIndex else { return false }
    return chatPinId(machineKey: String(rest[..<colon]), sessionId: String(rest[rest.index(after: colon)...])) == text
  }

  /// The pins a `bots.pins` value holds, read tolerantly: ids this build
  /// can't read are dropped, a repeat keeps its first place, at most 20.
  static func parsePins(_ value: Any?) -> [String] {
    // Only `v: 1` is a pins value; any other version reads as no pins.
    guard let object = value as? [String: Any],
          isOne(object["v"]),
          let ids = object["ids"] as? [Any] else { return [] }
    var out: [String] = []
    for id in ids {
      if out.count >= maxPins { break }
      if isPinId(id), let text = id as? String, !out.contains(text) { out.append(text) }
    }
    return out
  }

  static func isBotId(_ value: Any?) -> Bool {
    guard let value = value as? String else { return false }
    return idPattern.firstMatch(in: value, range: NSRange(location: 0, length: (value as NSString).length)) != nil
  }

  // MARK: Groups (desktop `BOT_GROUPS_SETTING_KEY`, `parseBotGroups`)

  private static func isGroupId(_ value: Any?) -> Bool {
    guard let value = value as? String else { return false }
    return groupIdPattern.firstMatch(in: value, range: NSRange(location: 0, length: (value as NSString).length)) != nil
  }

  /// A group name as shown: whitespace folded, cut at 36 characters. Nil when nothing is left.
  static func normalizeGroupName(_ value: Any?) -> String? {
    guard let text = value as? String else { return nil }
    let folded = text.split(whereSeparator: { $0.isWhitespace }).joined(separator: " ")
    guard !folded.isEmpty else { return nil }
    return String(String.UnicodeScalarView(folded.unicodeScalars.prefix(groupNameMaxChars)))
  }

  /// The groups a `bots.groups` value holds, read tolerantly like the desktop:
  /// entries this build can't read are dropped, repeats keep their first
  /// place, each item belongs to at most one group, at most 30 groups and 200
  /// members each are kept. Anything that isn't a `v: 1` value reads as none.
  static func parseGroups(_ value: Any?) -> [BotGroup] {
    guard let object = value as? [String: Any],
          isOne(object["v"]),
          let raw = object["groups"] as? [Any] else { return [] }
    var out: [BotGroup] = []
    var seenIds = Set<String>()
    var seenMembers = Set<String>()
    for entry in raw {
      if out.count >= maxGroups { break }
      guard let group = entry as? [String: Any] else { continue }
      guard let id = group["id"] as? String, isGroupId(id), !seenIds.contains(id) else { continue }
      guard let name = normalizeGroupName(group["name"]) else { continue }
      var members: [String] = []
      if let rawMembers = group["members"] as? [Any] {
        for member in rawMembers {
          if members.count >= maxGroupMembers { break }
          guard isPinId(member), let text = member as? String, !seenMembers.contains(text) else { continue }
          members.append(text)
          seenMembers.insert(text)
        }
      }
      seenIds.insert(id)
      out.append(BotGroup(id: id, name: name, collapsed: group["collapsed"] as? Bool == true, members: members))
    }
    return out
  }

  /// RFC 4648 base32, lower case, no padding, most significant bit first.
  static func base32(_ bytes: [UInt8]) -> String {
    var out = ""
    var buffer: UInt32 = 0
    var bits = 0
    for byte in bytes {
      buffer = (buffer << 8) | UInt32(byte)
      bits += 8
      while bits >= 5 {
        out.append(base32Alphabet[Int((buffer >> UInt32(bits - 5)) & 31)])
        bits -= 5
      }
      buffer &= (1 << UInt32(bits)) - 1
    }
    if bits > 0 { out.append(base32Alphabet[Int((buffer << UInt32(5 - bits)) & 31)]) }
    return out
  }

  /// A project's CTO scout id: `"cto_" + base32(sha256(utf8("cto:" + scope)))[0..20]`.
  static func ctoBotId(scope: String) -> String {
    let digest = SHA256.hash(data: Data("cto:\(scope)".utf8))
    return "cto_" + String(base32(Array(digest)).prefix(20))
  }

  /// The scope a project's CTO id is made from: `repo:<host>/<path>` for a
  /// project with an origin, else `local:<deviceId>:<projectId>`, else nil.
  static func ctoScope(origin: String?, deviceId: String?, projectId: String?) -> String? {
    if let repo = accountRepoScopeKey(origin) { return repo }
    let device = deviceId?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    let project = projectId?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    return device.isEmpty || project.isEmpty ? nil : "local:\(device):\(project)"
  }

  /// A new scout's id: `bot_` + 26 base32 characters of 130 random bits.
  static func newBotId() -> String {
    var bytes = [UInt8](repeating: 0, count: 17)
    _ = SecRandomCopyBytes(kSecRandomDefault, bytes.count, &bytes)
    return "bot_" + String(base32(bytes).prefix(26))
  }

  /// An scp-style remote, `git@host:owner/repo`. Compiled once: the scout list
  /// normalizes an origin for every scout and project it shows.
  private static let scpRemotePattern = try! NSRegularExpression(pattern: "^(?:[^@/:]+@)?([^:]+):(.+)$")

  /// Desktop `normalizeGitRemoteIdentity` (`crossMachineHandoff.ts`).
  static func normalizeGitRemoteIdentity(_ value: String?) -> String? {
    let trimmed = value?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    guard !trimmed.isEmpty else { return nil }
    func stripSuffix(_ text: String) -> String {
      var out = text
      if let mark = out.firstIndex(where: { $0 == "?" || $0 == "#" }) { out = String(out[..<mark]) }
      if out.lowercased().hasSuffix(".git") { out = String(out.dropLast(4)) }
      return out
    }
    if !trimmed.contains("://") {
      let withoutSuffix = stripSuffix(trimmed)
      let ns = withoutSuffix as NSString
      if let match = scpRemotePattern.firstMatch(in: withoutSuffix, range: NSRange(location: 0, length: ns.length)) {
        let host = ns.substring(with: match.range(at: 1))
        var path = ns.substring(with: match.range(at: 2))
        while path.hasPrefix("/") { path.removeFirst() }
        return "\(host.lowercased())/\(path)".lowercased()
      }
      return withoutSuffix.lowercased()
    }
    if let components = URLComponents(string: trimmed), let host = components.host, components.scheme != nil {
      var path = components.percentEncodedPath
      while path.hasPrefix("/") { path.removeFirst() }
      if path.lowercased().hasSuffix(".git") { path = String(path.dropLast(4)) }
      return "\(host.lowercased())/\(path)".lowercased()
    }
    return stripSuffix(trimmed).lowercased()
  }

  /// Desktop `accountRepoScopeKey`: `repo:<host>/<path>`, or nil for a remote with no path.
  static func accountRepoScopeKey(_ origin: String?) -> String? {
    guard let identity = normalizeGitRemoteIdentity(origin) else { return nil }
    var cleaned = identity
    // `/^[^/@]+@/`: a non-empty user part before the first `@`, with no `/`.
    if let at = cleaned.firstIndex(of: "@"), at != cleaned.startIndex, !cleaned[..<at].contains("/") {
      cleaned = String(cleaned[cleaned.index(after: at)...])
    }
    while cleaned.hasSuffix("/") { cleaned.removeLast() }
    guard cleaned.contains("/") else { return nil }
    return "repo:\(cleaned)"
  }

  /// A name as shown: whitespace folded, cut at 60 characters. Nil when nothing is left.
  static func normalizeName(_ value: Any?) -> String? {
    guard let text = value as? String else { return nil }
    let folded = text.split(whereSeparator: { $0.isWhitespace }).joined(separator: " ")
    guard !folded.isEmpty else { return nil }
    return String(String.UnicodeScalarView(folded.unicodeScalars.prefix(nameMaxChars)))
  }

  /// The old CTO avatar an older client reads for a scout's look (`botLookToLegacyAvatar`).
  static func legacyAvatar(for look: BotLook, base: CtoAvatarLook?) -> CtoAvatarLook {
    let shape: String = {
      switch look.animal {
      case .penguin: return "pebble"
      case .frog, .dog: return "bean"
      case .fox, .lion: return "spark"
      case .owl, .monkey: return "chip"
      case .koala, .cat: return "drop"
      case .bunny, .deer: return "cloud"
      case .bear: return "hex"
      }
    }()
    let hex: String = {
      switch look.color {
      case .indigo: return "#7c9cff"
      case .sky: return "#46bdf0"
      case .emerald: return "#3ecf9c"
      case .lime: return "#a8d35a"
      case .amber: return "#f4bf4f"
      case .orange: return "#ff9150"
      case .rose: return "#ff6b7e"
      case .pink: return "#f28ac9"
      case .violet: return "#9a72ff"
      case .slate: return "#556079"
      case .teal: return "#00d5be"
      case .red: return "#ff6467"
      }
    }()
    return CtoAvatarLook(
      shape: shape,
      color: hex,
      eyes: base?.eyes ?? CtoAvatarLook.default.eyes,
      energy: base?.energy ?? CtoAvatarLook.default.energy
    )
  }

  /// The CTO-style look a scout's page draws with (its working line, glow and
  /// state cards): its shape, in the neutral default colour, since a scout's
  /// colour is shown nowhere.
  static func displayAvatar(for look: BotLook) -> CtoAvatarLook {
    var avatar = legacyAvatar(for: look, base: nil)
    avatar.color = CtoAvatarLook.default.color
    return avatar
  }

  /// The old `cto.homeMachine` record written beside a CTO scout's home (`botHomeToCtoHomeRecord`).
  static func ctoHomeRecord(for home: BotHome) -> [String: Any]? {
    switch home {
    case let .machine(deviceId, name, hostname, chosenAt):
      return ["version": 1, "deviceId": deviceId, "name": name, "hostname": hostname as Any? ?? NSNull(), "chosenAt": chosenAt]
    case let .cloud(instanceId, deviceId, _, name, _, chosenAt):
      guard let instanceId, !instanceId.isEmpty else { return nil }
      let shown = name?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
      return [
        "version": 1,
        "deviceId": deviceId as Any? ?? NSNull(),
        "name": shown.isEmpty ? Brand.cloudName : shown,
        "hostname": NSNull(),
        "chosenAt": chosenAt,
        "cloudInstanceId": instanceId,
      ]
    }
  }

  // MARK: Reading the rows

  private static func nonEmpty(_ value: Any?) -> String? {
    guard let text = value as? String, !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return nil }
    return text
  }

  /// `value === null || typeof value === "string"`; `.some(nil)` is a JSON null.
  private static func stringOrNull(_ value: Any?) -> (ok: Bool, value: String?) {
    if value == nil || value is NSNull { return (true, nil) }
    if let text = value as? String { return (true, text) }
    return (false, nil)
  }

  private static func count(_ value: Any?) -> Int? {
    guard let number = value as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID() else { return nil }
    let double = number.doubleValue
    guard double.isFinite, double >= 0 else { return nil }
    return Int(double.rounded(.down))
  }

  /// `value === 1`: the number one, never `true`.
  private static func isOne(_ value: Any?) -> Bool {
    guard let number = value as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID() else { return false }
    return number.doubleValue == 1
  }

  private static func isBool(_ value: Any?) -> Bool? {
    guard let number = value as? NSNumber, CFGetTypeID(number) == CFBooleanGetTypeID() else { return nil }
    return number.boolValue
  }

  private static func stamp(_ row: BotRegistryRowInput) -> Double {
    guard let text = row.updatedAt, let date = parseISODate(text) else { return -Double.infinity }
    return date.timeIntervalSince1970
  }

  private static let isoFormatterLock = NSLock()
  // Serialized by `isoFormatterLock`.
  private nonisolated(unsafe) static let isoFractionalFormatter: ISO8601DateFormatter = {
    let formatter = ISO8601DateFormatter()
    formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    return formatter
  }()
  private nonisolated(unsafe) static let isoStandardFormatter = ISO8601DateFormatter()

  static func parseISODate(_ text: String) -> Date? {
    isoFormatterLock.lock()
    defer { isoFormatterLock.unlock() }
    if let date = isoFractionalFormatter.date(from: text) { return date }
    return isoStandardFormatter.date(from: text)
  }

  static func nowISO() -> String {
    isoFormatterLock.lock()
    defer { isoFormatterLock.unlock() }
    return isoFractionalFormatter.string(from: Date())
  }

  private static func readRecord(id: String, value: Any?) -> BotRecord? {
    guard let object = value as? [String: Any], isOne(object["v"]), object["id"] as? String == id else { return nil }
    let kindText = object["kind"] as? String
    let kind: BotKind
    if kindText == "cto", id.hasPrefix("cto_") { kind = .cto }
    else if kindText == "bot", id.hasPrefix("bot_") { kind = .bot }
    else { return nil }
    guard let name = normalizeName(object["name"]), let createdAt = nonEmpty(object["createdAt"]) else { return nil }
    let createdBy: BotCreatedBy = {
      if let by = object["createdBy"] as? [String: Any], by["kind"] as? String == "bot", isBotId(by["botId"]),
         let botId = by["botId"] as? String {
        return .bot(botId: botId)
      }
      return .person
    }()
    let lookObject = object["look"] as? [String: Any]
    let personality = (object["personality"] as? String).flatMap { personalities.contains($0) ? $0 : nil }
    return BotRecord(
      id: id,
      kind: kind,
      name: name,
      look: BotLook(animal: lookObject?["animal"] as? String, color: lookObject?["color"] as? String, skin: lookObject?["skin"] as? String, seed: id),
      personality: personality,
      createdAt: createdAt,
      createdBy: createdBy,
      deletedAt: nonEmpty(object["deletedAt"])
    )
  }

  /// The most addresses of one repository a CTO's project note holds.
  private static let projectAddressesMax = 20

  /// The CTO ids that stand for another CTO (`mergedCtos`). `bots` is oldest
  /// first: of the CTOs one repository's addresses name, the oldest is its CTO.
  /// Notes that share an address are one group.
  private static func mergedCtos(_ bots: [BotSummary]) -> [String: String] {
    var groups: [Set<String>] = []
    for bot in bots where bot.record.kind == .cto {
      guard let addresses = bot.project?.addresses, !addresses.isEmpty else { continue }
      let ids = Set([bot.id] + addresses.map { ctoBotId(scope: $0) })
      let joined = groups.filter { !$0.isDisjoint(with: ids) }
      groups.removeAll { !$0.isDisjoint(with: ids) }
      groups.append(joined.reduce(ids) { $0.union($1) })
    }
    var merged: [String: String] = [:]
    for ids in groups {
      guard let into = bots.first(where: { ids.contains($0.id) })?.id else { continue }
      for id in ids where id != into { merged[id] = into }
    }
    return merged
  }

  // MARK: A project's main scout (desktop `projectMainScout`, `mainScoutNotes`)

  private static func scopes(_ project: BotProjectNote?) -> [String] {
    [accountRepoScopeKey(project?.origin)].compactMap { $0 } + (project?.addresses ?? [])
  }

  /// Only a CTO's note lists a repository's addresses, a deleted one's included.
  private static func addresses(ofProject scope: String, in registry: BotRegistryParse) -> Set<String> {
    let notes = registry.bots.filter { $0.record.kind == .cto }.map(\.project) + registry.deleted.map(\.project)
    let known = notes.first { $0?.addresses.isEmpty == false && scopes($0).contains(scope) } ?? nil
    return Set([scope] + scopes(known))
  }

  /// The scouts of the repository at `scope`, by any of its known addresses.
  private static func scouts(ofProject scope: String, in registry: BotRegistryParse) -> [BotSummary] {
    let known = addresses(ofProject: scope, in: registry)
    return registry.bots.filter { !known.isDisjoint(with: scopes($0.project)) }
  }

  private static func mainStamp(_ bot: BotSummary) -> String? {
    guard let project = bot.project else { return nil }
    if let mainAt = project.mainAt { return mainAt }
    return bot.record.kind == .cto ? "" : nil
  }

  /// The project's main scout. `none`: it has none by the person's choice, not only because its CTO isn't read yet.
  static func mainScout(ofProject scope: String, in registry: BotRegistryParse) -> (scout: BotSummary?, none: Bool) {
    let scouts = scouts(ofProject: scope, in: registry)
    var main: (scout: BotSummary, at: String)?
    for bot in scouts {
      guard let at = mainStamp(bot) else { continue }
      if main.map({ at > $0.at }) ?? true { main = (bot, at) }
    }
    let ctoKnown = scouts.contains { $0.record.kind == .cto }
      || addresses(ofProject: scope, in: registry).contains { registry.isDeleted(ctoBotId(scope: $0)) }
    return (main?.scout, main == nil && ctoKnown)
  }

  /// Makes a scout its project's main scout, or leaves the project with none:
  /// off is written on every scout that would take its place.
  static func mainScoutWrites(_ bot: BotSummary, main: Bool, in registry: BotRegistryParse) -> [BotRegistryWrite] {
    guard let project = bot.project, let scope = accountRepoScopeKey(project.origin) else { return [] }
    func write(_ bot: BotSummary, _ note: BotProjectNote, _ mainAt: String?) -> BotRegistryWrite {
      var note = note
      note.mainAt = .some(mainAt)
      return BotRegistryWrite(part: .project, botId: bot.id, value: note.json)
    }
    if main { return [write(bot, project, nowISO())] }
    return scouts(ofProject: scope, in: registry).compactMap { other in
      guard let note = other.project, mainStamp(other) != nil else { return nil }
      return write(other, note, nil)
    }
  }

  /// `.none`: unreadable. `.some(nil)`: no project.
  private static func readProject(_ value: Any?) -> BotProjectNote?? {
    if value is NSNull { return .some(nil) }
    guard let object = value as? [String: Any], let name = nonEmpty(object["name"]) else { return .none }
    let origin = stringOrNull(object["origin"])
    guard origin.ok else { return .none }
    var note = BotProjectNote(origin: origin.value, name: name.trimmingCharacters(in: .whitespacesAndNewlines))
    if object.keys.contains("localDeviceId") {
      let local = object["localDeviceId"]
      if local is NSNull { note.localDeviceId = .some(nil) } else if let text = local as? String { note.localDeviceId = .some(text) }
    }
    if let addresses = object["addresses"] as? [Any] {
      note.addresses = Array(addresses.compactMap { $0 as? String }.filter { $0.hasPrefix("repo:") }.prefix(projectAddressesMax))
    }
    if let mainAt = nonEmpty(object["mainAt"]) { note.mainAt = .some(mainAt) } else if object["mainAt"] is NSNull { note.mainAt = .some(nil) }
    return .some(note)
  }

  private static func readHome(_ value: Any?) -> BotHome? {
    guard let object = value as? [String: Any], let chosenAt = nonEmpty(object["chosenAt"]) else { return nil }
    switch object["kind"] as? String {
    case "machine":
      guard let deviceId = nonEmpty(object["deviceId"]), let name = nonEmpty(object["name"]) else { return nil }
      let hostname = stringOrNull(object["hostname"])
      return .machine(deviceId: deviceId, name: name, hostname: hostname.ok ? hostname.value : nil, chosenAt: chosenAt)
    case "cloud":
      let instanceId = stringOrNull(object["instanceId"])
      let deviceId = stringOrNull(object["deviceId"])
      let machineKey = stringOrNull(object["machineKey"])
      guard instanceId.ok, deviceId.ok, machineKey.ok else { return nil }
      let name = stringOrNull(object["name"])
      let shapeId = nonEmpty(object["shapeId"])
      let sizeId = cloudSizeKey(shapeId: shapeId, sizeId: nonEmpty(object["sizeId"]))
        .flatMap { shapeId == nil && cloudSizeKind(key: $0) == nil ? nil : $0 }
      return .cloud(instanceId: instanceId.value, deviceId: deviceId.value, machineKey: machineKey.value, name: name.ok ? name.value : nil, sizeId: sizeId, chosenAt: chosenAt)
    default:
      return nil
    }
  }

  private static func readBrain(_ value: Any?) -> BotBrain? {
    guard let object = value as? [String: Any] else { return nil }
    let model = stringOrNull(object["modelId"])
    let effort = stringOrNull(object["reasoningEffort"])
    guard model.ok, effort.ok else { return nil }
    let useApiKey = isBool(object["useApiKey"]) == true && nativeProvider(modelId: model.value) != nil
    return BotBrain(modelId: model.value, reasoningEffort: effort.value, useApiKey: useApiKey ? true : nil)
  }

  // MARK: The API key choice

  /// The id of a provider's default stored key (desktop `DEFAULT_API_CREDENTIAL_ID`).
  static let defaultCredentialId = "default"

  /// The provider whose subscription or default key runs this model, or nil for
  /// any other model and for another stored key's route (desktop
  /// `botBrainNativeProvider`): `claude:<key id>:<model>` names its key.
  static func nativeProvider(modelId: String?) -> BotNativeProvider? {
    guard let id = nonEmptyTrimmed(modelId) else { return nil }
    let parts = id.split(separator: ":", maxSplits: 2, omittingEmptySubsequences: false).map(String.init)
    if parts.count == 3, !parts[1].isEmpty, !parts[2].isEmpty {
      return parts[1] == defaultCredentialId ? BotNativeProvider(rawValue: parts[0]) : nil
    }
    if let slash = id.firstIndex(of: "/") {
      switch id[..<slash].lowercased() {
      case "anthropic": return .claude
      case "openai": return .codex
      default: return nil
      }
    }
    // "unknown", not empty: an empty provider reads as Claude there.
    return BotNativeProvider(rawValue: providerFamilyKey(workComposerRuntimeProvider(forModelId: id, currentProvider: "unknown")))
  }

  /// A model change keeps the chosen key only within the same provider (desktop `keepBotApiKey`).
  static func keepsApiKey(_ brain: BotBrain?, next modelId: String?) -> Bool {
    guard brain?.useApiKey == true, let provider = nativeProvider(modelId: brain?.modelId) else { return false }
    return provider == nativeProvider(modelId: modelId)
  }

  /// Whether a home's own model choice names the default key (desktop `botBrainPreferencesUseApiKey`).
  static func usesApiKey(_ preferences: CtoModelPreferences?) -> Bool {
    guard let preferences, nonEmptyTrimmed(preferences.presetId) == nil,
          nonEmptyTrimmed(preferences.credentialId) == defaultCredentialId,
          let provider = nativeProvider(modelId: preferences.modelId) else { return false }
    return provider.rawValue == providerFamilyKey(preferences.provider)
  }

  /// The status row's `activity` (desktop `botActivityLine`): spaces folded,
  /// at most 80 characters. Anything but a non-empty string is no line; it
  /// never makes the row unreadable (an older brain writes none).
  static func activityLine(_ value: Any?) -> String? {
    guard let text = value as? String else { return nil }
    let folded = text.split(whereSeparator: { $0.isWhitespace }).joined(separator: " ")
    guard !folded.isEmpty else { return nil }
    return String(folded.prefix(80))
  }

  /// One `bots.status.<id>` value, read as `parse` reads it.
  static func statusValue(_ value: Any?) -> BotStatus? { readStatus(value) }

  private static func readStatus(_ value: Any?) -> BotStatus? {
    guard let object = value as? [String: Any], isOne(object["v"]),
          let homeDeviceId = nonEmpty(object["homeDeviceId"]),
          let lastReplySeq = count(object["lastReplySeq"]),
          let needsYou = isBool(object["needsYou"]),
          let working = isBool(object["working"]),
          let updatedAt = nonEmpty(object["updatedAt"]) else { return nil }
    let sessionId = stringOrNull(object["sessionId"])
    let lastReplyAt = stringOrNull(object["lastReplyAt"])
    let needsYouSince = stringOrNull(object["needsYouSince"])
    guard sessionId.ok, lastReplyAt.ok, needsYouSince.ok else { return nil }
    return BotStatus(
      homeDeviceId: homeDeviceId,
      sessionId: sessionId.value,
      lastReplySeq: lastReplySeq,
      lastReplyAt: lastReplyAt.value,
      needsYou: needsYou,
      needsYouSince: needsYouSince.value,
      working: working,
      updatedAt: updatedAt,
      activity: activityLine(object["activity"]),
      texts: isBool(object["texts"]) == true
    )
  }

  /// The rows of a new read, with the newest status known. A home pushes a status at once and
  /// writes the account row a little later, so a read in between still has the row before: it
  /// never takes back what the home already said (`withNewestStatus` in botsStore.ts).
  static func keepingNewestStatus(held: [BotRegistryRowInput], next: [BotRegistryRowInput]) -> [BotRegistryRowInput] {
    let prefix = settingKey(.status, "")
    var known: [String: BotRegistryRowInput] = [:]
    for row in held where row.key.hasPrefix(prefix) { known[row.key] = row }
    return next.map { row in
      guard let heldRow = known[row.key], !row.deleted,
            let heldStatus = statusValue(heldRow.value), let status = statusValue(row.value),
            heldStatus.homeDeviceId == status.homeDeviceId,
            let heldAt = parseISODate(heldStatus.updatedAt), let at = parseISODate(status.updatedAt),
            heldAt > at else { return row }
      return heldRow
    }
  }

  /// The scouts on the account, from its settings rows (`parseBotRows`).
  static func parse(_ rows: [BotRegistryRowInput]) -> BotRegistryParse {
    var newest: [String: BotRegistryRowInput] = [:]
    for row in rows where row.scope == scope && row.key.hasPrefix(keyPrefix) {
      if let held = newest[row.key], stamp(row) < stamp(held) { continue }
      newest[row.key] = row
    }

    var skipped: [BotRowSkip] = []
    var parsed: [(key: String, part: BotRegistryPart, id: String, row: BotRegistryRowInput)] = []
    var pinned: [String] = []
    var rawGroups: [BotGroup] = []
    for (key, row) in newest {
      if key == pinsKey {
        pinned = row.deleted ? [] : parsePins(row.value)
        continue
      }
      if key == groupsKey {
        rawGroups = row.deleted ? [] : parseGroups(row.value)
        continue
      }
      if row.deleted { continue }
      let rest = key.dropFirst(keyPrefix.count)
      guard let dot = rest.firstIndex(of: "."), dot > rest.startIndex else {
        skipped.append(BotRowSkip(key: key, reason: .unknownPart))
        continue
      }
      guard let part = BotRegistryPart(rawValue: String(rest[..<dot])) else {
        skipped.append(BotRowSkip(key: key, reason: .unknownPart))
        continue
      }
      let id = String(rest[rest.index(after: dot)...])
      guard isBotId(id) else {
        skipped.append(BotRowSkip(key: key, reason: .badId))
        continue
      }
      parsed.append((key, part, id, row))
    }

    var deletedAt: [String: String] = [:]
    var deletedCtoProjects: [String: BotProjectNote] = [:]
    var records: [String: BotRecord] = [:]
    for entry in parsed {
      if entry.part == .deleted {
        let object = entry.row.value as? [String: Any]
        deletedAt[entry.id] = nonEmpty(object?["deletedAt"]) ?? entry.row.updatedAt ?? ""
      } else if entry.part == .bot {
        // `value.id !== undefined && value.id !== key's id` (a JSON null counts).
        if let object = entry.row.value as? [String: Any], object.keys.contains("id"), (object["id"] as? String) != entry.id {
          skipped.append(BotRowSkip(key: entry.key, reason: .idMismatch))
          continue
        }
        guard let record = readRecord(id: entry.id, value: entry.row.value) else {
          skipped.append(BotRowSkip(key: entry.key, reason: .unreadable))
          continue
        }
        records[entry.id] = record
      }
    }
    for (id, record) in records where record.deletedAt != nil && deletedAt[id] == nil {
      deletedAt[id] = record.deletedAt
    }

    var summaries: [String: BotSummary] = [:]
    for (id, record) in records where deletedAt[id] == nil {
      var live = record
      live.deletedAt = nil
      summaries[id] = BotSummary(record: live, project: nil, home: nil, brain: nil, muted: false, status: nil, readSeq: 0)
    }

    for entry in parsed where entry.part != .bot && entry.part != .deleted {
      if deletedAt[entry.id] != nil {
        if entry.part == .project, entry.id.hasPrefix("cto_"), let project = readProject(entry.row.value) {
          deletedCtoProjects[entry.id] = project
        }
        skipped.append(BotRowSkip(key: entry.key, reason: .deleted))
        continue
      }
      guard var summary = summaries[entry.id] else {
        skipped.append(BotRowSkip(key: entry.key, reason: .noBot))
        continue
      }
      let value = entry.row.value
      var readable = true
      switch entry.part {
      case .project:
        if let project = readProject(value) { summary.project = project } else { readable = false }
      case .home:
        if let home = readHome(value) { summary.home = home } else { readable = false }
      case .brain:
        if let brain = readBrain(value) { summary.brain = brain } else { readable = false }
      case .mute:
        if let muted = isBool(value) { summary.muted = muted } else { readable = false }
      case .status:
        if let status = readStatus(value) { summary.status = status } else { readable = false }
      case .read:
        if let object = value as? [String: Any], let seq = count(object["seq"]) { summary.readSeq = seq } else { readable = false }
      case .bot, .deleted:
        break
      }
      summaries[entry.id] = summary
      if !readable { skipped.append(BotRowSkip(key: entry.key, reason: .unreadable)) }
    }

    let live = summaries.values.sorted { a, b in
      if a.record.createdAt != b.record.createdAt { return a.record.createdAt < b.record.createdAt }
      return a.id < b.id
    }
    let merged = mergedCtos(live)
    let bots = live.filter { merged[$0.id] == nil }
    let deleted = deletedAt.map { (id: $0.key, deletedAt: $0.value, project: deletedCtoProjects[$0.key]) }.sorted { $0.id < $1.id }
    var pins: [String] = []
    for id in pinned.map({ merged[$0] ?? $0 }) where !pins.contains(id) && (!isBotId(id) || summaries[id] != nil) { pins.append(id) }
    // A group's members follow the same rules: a renamed CTO maps to its one
    // id, gone scouts drop out, and an item stays in its first group.
    var seenGroupMembers = Set<String>()
    var groups: [BotGroup] = []
    for group in rawGroups {
      var members: [String] = []
      for raw in group.members {
        let id = isBotId(raw) ? (merged[raw] ?? raw) : raw
        if seenGroupMembers.contains(id) { continue }
        if isBotId(id) && summaries[id] == nil { continue }
        seenGroupMembers.insert(id)
        members.append(id)
      }
      groups.append(BotGroup(id: group.id, name: group.name, collapsed: group.collapsed, members: members))
    }
    return BotRegistryParse(bots: bots, deleted: deleted, skipped: skipped.sorted { $0.key < $1.key }, pins: pins, groups: groups, merged: merged)
  }

  // MARK: Writing

  private static func probeRecord(_ botId: String) -> [String: Any] {
    [
      "v": 1, "id": botId, "kind": botId.hasPrefix("cto_") ? "cto" : "bot", "name": "probe",
      "look": ["animal": "lion", "color": "indigo"], "createdAt": "1970-01-01T00:00:00.000Z",
      "createdBy": ["kind": "person"],
    ]
  }

  /// The write, or a plain refusal: a value is accepted only when `parse`
  /// reads it back, so the phone never puts a row on the account another
  /// client drops (`readBotRegistryWrite`).
  static func validate(_ write: BotRegistryWrite) throws -> BotRegistryWrite {
    guard isBotId(write.botId) else { throw BotRegistryRefusal(message: "That isn't a \(Brand.botNoun)'s id.") }
    let key = settingKey(write.part, write.botId)
    let stampText = "1970-01-01T00:00:01.000Z"
    switch write.part {
    case .deleted:
      guard let object = write.value as? [String: Any], isOne(object["v"]),
            let at = nonEmpty(object["deletedAt"]) else {
        throw BotRegistryRefusal(message: "A \(Brand.botNoun)'s delete needs the time it was deleted.")
      }
      return BotRegistryWrite(part: .deleted, botId: write.botId, value: ["v": 1, "deletedAt": at])
    case .bot:
      let parsed = parse([BotRegistryRowInput(scope: scope, key: key, value: write.value, updatedAt: stampText)])
      guard parsed.bots.contains(where: { $0.id == write.botId }) || parsed.isDeleted(write.botId) else {
        throw BotRegistryRefusal(message: "That \(Brand.botNoun) can't be saved: its name, look or id isn't one \(Brand.name) can read.")
      }
      return write
    default:
      let parsed = parse([
        BotRegistryRowInput(scope: scope, key: settingKey(.bot, write.botId), value: probeRecord(write.botId), updatedAt: stampText),
        BotRegistryRowInput(scope: scope, key: key, value: write.value, updatedAt: stampText),
      ])
      if parsed.skipped.contains(where: { $0.key == key }) {
        throw BotRegistryRefusal(message: "That \(write.part.rawValue) can't be saved for a \(Brand.botNoun): \(Brand.name) can't read it back.")
      }
      // Only what every client reads: a key choice goes with a native model or not at all.
      if write.part == .brain, let brain = readBrain(write.value) {
        return BotRegistryWrite(part: .brain, botId: write.botId, value: brain.json)
      }
      return write
    }
  }

  static func isDeleteWrite(_ write: BotRegistryWrite) -> Bool {
    if write.part == .deleted { return true }
    guard write.part == .bot, let object = write.value as? [String: Any] else { return false }
    return nonEmpty(object["deletedAt"]) != nil
  }

  /// The rows one write puts on the account, in order (`planBotRegistryWrite`).
  static func plan(_ named: BotRegistryWrite, registry: BotRegistryParse, now: String = nowISO()) throws -> [BotRegistryRowWrite] {
    // A renamed repository's CTO named by another address's id is that one CTO.
    var write = named
    if let botId = registry.merged[named.botId] {
      write.botId = botId
      if named.part == .bot, var record = named.value as? [String: Any] {
        record["id"] = botId
        write.value = record
      }
    }
    let key = settingKey(write.part, write.botId)
    let deleted = registry.isDeleted(write.botId)
    let live = registry.bots.first { $0.id == write.botId }

    if isDeleteWrite(write) {
      let object = write.value as? [String: Any]
      let deletedAt = nonEmpty(object?["deletedAt"]) ?? now
      var rows = [BotRegistryRowWrite(scope: scope, key: settingKey(.deleted, write.botId), value: ["v": 1, "deletedAt": deletedAt])]
      var record: [String: Any]?
      if write.part == .bot {
        record = object
      } else if let live {
        var plain = live.record
        plain.deletedAt = nil
        record = plain.json
      }
      if var record {
        record["deletedAt"] = deletedAt
        rows.append(BotRegistryRowWrite(scope: scope, key: settingKey(.bot, write.botId), value: record))
      }
      // A renamed repository's CTO goes at every address, or the next one would show again.
      for id in registry.merged.filter({ $0.value == write.botId }).keys.sorted() {
        rows.append(BotRegistryRowWrite(scope: scope, key: settingKey(.deleted, id), value: ["v": 1, "deletedAt": deletedAt]))
      }
      return rows
    }

    if deleted { throw BotRegistryRefusal(message: "That \(Brand.botNoun) was deleted, so it can't be changed.") }
    if write.part == .bot, live == nil, registry.bots.count >= maxPerAccount {
      throw BotRegistryRefusal(message: "Your account has \(maxPerAccount) \(Brand.botsNoun), the most it can have. Delete one to make another.")
    }

    var rows = [BotRegistryRowWrite(scope: scope, key: key, value: write.value)]
    if write.part == .home, write.botId.hasPrefix("cto_"),
       let homeObject = write.value as? [String: Any],
       let home = readHome(homeObject),
       let legacy = ctoHomeRecord(for: home) {
      // Each address of a renamed repository, so every reader sees the move.
      var scopes = accountRepoScopeKey(live?.project?.origin).map { [$0] } ?? []
      for address in live?.project?.addresses ?? [] where !scopes.contains(address) { scopes.append(address) }
      for scopeKey in scopes {
        rows.append(BotRegistryRowWrite(scope: scopeKey, key: "cto.homeMachine", value: legacy))
      }
    }
    return rows
  }

  /// The rows a batch puts on the account, in order (desktop
  /// `planBotRegistryBatch`). Each change is planned against what the earlier
  /// ones leave, and a refusal of any of them returns no row at all.
  ///
  /// A scout that ends on DAEX Cloud must pass `BotCloudRoute` when the batch
  /// sets its model, makes it, or moves it there. Resizing its existing
  /// computer, clearing a dead computer and personal homes need no check.
  static func planBatch(
    _ writes: [BotRegistryWrite],
    rows: [BotRegistryRowInput],
    now: String = nowISO(),
    expecting expected: BotSummary? = nil,
    planOn: (CloudPlanProvider) -> Bool = { _ in false },
    keyState: (BotNativeProvider) -> CloudSignInKeyState
  ) throws -> [BotRegistryRowWrite] {
    // A move or a key choice belongs to the home and model the person saw.
    // Recheck on every plan, including after refreshing Cloud sign-ins.
    let previous = parse(rows)
    if let expected {
      guard let latest = previous.bots.first(where: { $0.id == expected.id }),
            latest.home == expected.home, latest.brain == expected.brain else {
        throw BotRegistryRefusal(message: "This \(Brand.botNoun)'s computer or model changed. Check it before saving.")
      }
    }
    var current = rows
    var planned: [BotRegistryRowWrite] = []
    for write in writes {
      for row in try plan(write, registry: parse(current), now: now) {
        planned.append(row)
        current.removeAll { $0.key == row.key && $0.scope == row.scope }
        current.append(BotRegistryRowInput(scope: row.scope, key: row.key, value: row.value, updatedAt: now))
      }
    }

    func value(_ part: BotRegistryPart, _ id: String, in rows: [BotRegistryRowInput]) -> Any? {
      let key = settingKey(part, id)
      guard let newest = rows.filter({ $0.scope == scope && $0.key == key }).max(by: { stamp($0) < stamp($1) }), !newest.deleted else { return nil }
      return newest.value
    }
    func ids(_ part: BotRegistryPart) -> Set<String> {
      let prefix = settingKey(part, "")
      return Set(planned.filter { $0.scope == scope && $0.key.hasPrefix(prefix) }.map { String($0.key.dropFirst(prefix.count)) })
    }
    let before = Set(previous.bots.map(\.id))
    let after = Set(parse(current).bots.map(\.id))
    let brained = ids(.brain)
    let moved = ids(.home)
    let made = after.subtracting(before)
    for id in brained.union(moved).union(made).sorted() {
      guard case let .cloud(instance, device, machine, _, _, _)? = readHome(value(.home, id, in: current)) else { continue }
      if !brained.contains(id), !made.contains(id),
         case let .cloud(oldInstance, oldDevice, oldMachine, _, _, _)? = readHome(value(.home, id, in: rows)),
         instance == nil || instance == oldInstance,
         device == nil || device == oldDevice,
         machine == nil || machine == oldMachine { continue }
      let route = BotCloudRoute(readBrain(value(.brain, id, in: current)), planOn: planOn, keyState: keyState)
      if route.refusal != nil { throw BotCloudRouteRefusal(route: route) }
    }
    return planned
  }
}

// MARK: - The relay (account settings store)

/// The registry's two account calls: read every `all` row (paged), write rows.
struct BotRegistryClient {
  enum ClientError: LocalizedError {
    case signedOut, unsupported, refused(String), transport
    var errorDescription: String? {
      switch self {
      case .signedOut: return "Sign in to \(Brand.name) to see your \(Brand.botsNoun)."
      case .unsupported: return "\(Brand.botsName) aren't on this account's server yet."
      case .refused(let message): return message
      case .transport: return "\(Brand.name) couldn't reach your account. Check the connection and try again."
      }
    }
  }

  var session: URLSession = .adeAccount

  @MainActor
  func readAll() async throws -> [BotRegistryRowInput] {
    guard let base = AccountConfig.attentionRelayBaseURL else { throw ClientError.signedOut }
    var rows: [BotRegistryRowInput] = []
    var cursor: String?
    // The relay pages a long list; 5,000 rows per account at most.
    for _ in 0..<40 {
      var components = URLComponents(url: settingsURL(base), resolvingAgainstBaseURL: false)
      var query = [URLQueryItem(name: "scope", value: BotRegistry.scope)]
      if let cursor { query.append(URLQueryItem(name: "since", value: cursor)) }
      components?.queryItems = query
      guard let url = components?.url else { throw ClientError.transport }
      let data = try await send(url: url, method: "GET", body: nil)
      guard let object = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else { throw ClientError.transport }
      for row in (object["settings"] as? [[String: Any]]) ?? [] {
        guard let scope = row["scope"] as? String, let key = row["key"] as? String else { continue }
        rows.append(BotRegistryRowInput(
          scope: scope,
          key: key,
          value: row["value"],
          updatedAt: row["updatedAt"] as? String,
          deleted: (row["deleted"] as? Bool) == true
        ))
      }
      let next = object["cursor"] as? String
      guard (object["truncated"] as? Bool) == true, let next, next != cursor else { break }
      cursor = next
    }
    return rows
  }

  @MainActor
  func write(_ rows: [BotRegistryRowWrite]) async throws {
    guard let base = AccountConfig.attentionRelayBaseURL else { throw ClientError.signedOut }
    let changedAt = BotRegistry.nowISO()
    let body = try JSONSerialization.data(withJSONObject: [
      "deviceId": AccountService.shared.attentionDeviceId,
      "settings": rows.map { ["scope": $0.scope, "key": $0.key, "value": $0.value, "changedAt": changedAt] },
    ])
    _ = try await send(url: settingsURL(base), method: "PUT", body: body)
  }

  private func settingsURL(_ base: URL) -> URL {
    base.appendingPathComponent("attention").appendingPathComponent("account").appendingPathComponent("settings")
  }

  /// One request with the account bearer, retried once with a fresh token after a 401.
  @MainActor
  private func send(url: URL, method: String, body: Data?) async throws -> Data {
    let account = AccountService.shared
    guard account.phase == .signedIn, let pairing = await account.pairingSession() else { throw ClientError.signedOut }
    let urlSession = session
    func request(_ token: String) async throws -> (Data, HTTPURLResponse) {
      var request = URLRequest(url: url)
      request.httpMethod = method
      request.httpBody = body
      request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
      request.setValue("application/json", forHTTPHeaderField: "Accept")
      if body != nil { request.setValue("application/json", forHTTPHeaderField: "Content-Type") }
      request.setValue(UUID().uuidString.lowercased(), forHTTPHeaderField: "X-ADE-Correlation-ID")
      request.timeoutInterval = 15
      request.cachePolicy = .reloadIgnoringLocalCacheData
      do {
        let (data, response) = try await urlSession.data(for: request)
        guard let http = response as? HTTPURLResponse else { throw ClientError.transport }
        return (data, http)
      } catch let error as ClientError {
        throw error
      } catch {
        throw ClientError.transport
      }
    }
    var (data, http) = try await request(pairing.token)
    if http.statusCode == 401,
       account.isPairingCommitAuthorized(pairing.authorization),
       let refreshed = try? await account.freshRelaySession(expectedAuthorization: pairing.authorization).token {
      (data, http) = try await request(refreshed)
    }
    guard account.isPairingCommitAuthorized(pairing.authorization) else { throw ClientError.signedOut }
    switch http.statusCode {
    case 200..<300: return data
    case 404: throw ClientError.unsupported
    case 400, 409, 413, 507:
      let object = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
      let message = ((object?["error"] as? [String: Any])?["message"] as? String) ?? (object?["error"] as? String)
      throw ClientError.refused(message ?? "\(Brand.name) couldn't save that \(Brand.botNoun) change.")
    default: throw ClientError.transport
    }
  }
}

// MARK: - Where a scout lives, as a screen needs it

/// The view of one scout's home from this phone (desktop `resolveBotHome`).
struct BotHomeView: Equatable {
  enum Kind: Equatable { case machine, cloud, none }
  var kind: Kind
  /// The computer's name, or "DAEX Cloud".
  var label: String
  /// The fleet key every call goes to; nil while there is none (no home, or a
  /// cloud scout whose computer is not made yet).
  var fleetKey: String?
  /// Live calls reach the home now.
  var live: Bool
  /// One of the person's own computers that cannot be reached. Never true for a cloud home.
  var offline: Bool
  /// A cloud home whose computer is not connected: read from the account, queue sends.
  var resting: Bool
  /// The home's account machine key, when known.
  var accountMachineKey: String?
  /// `offline` here, but the account says the computer is on: only not connected.
  var awake = false

  /// Why an `offline` home can't be reached.
  var offlineLine: String { awake ? "Not connected" : "Machine offline" }
  var offlineSentence: String { awake ? "\(label) isn't connected" : "\(label) is offline" }

  static let none = BotHomeView(kind: .none, label: "No home yet", fleetKey: nil, live: false, offline: false, resting: false, accountMachineKey: nil)
}

extension SyncService {
  /// Where `bot` lives and whether it can be reached now. Reads only this
  /// phone's own connection state: no call.
  func botHomeView(_ bot: BotSummary) -> BotHomeView {
    guard let home = bot.home else { return .none }
    switch home {
    case let .machine(deviceId, name, _, _):
      let fleetKey = HiddenMachineStore.fleetKey(deviceId: deviceId)
      let live = botFleetKeyIsLive(fleetKey)
      let account = AccountService.shared.machine(forFleetKey: fleetKey)
      let shownName = machineFleet?.machine(for: fleetKey)?.name ?? (fleetKey == workspaceMachineKey ? workspaceMachineDisplayName : account?.displayName ?? name)
      return BotHomeView(
        kind: .machine,
        label: nonEmptyTrimmed(shownName) ?? name,
        fleetKey: fleetKey,
        live: live,
        offline: !live,
        resting: false,
        accountMachineKey: account?.machineKey,
        awake: !live && account?.online == true
      )
    case let .cloud(_, deviceId, machineKey, _, _, _):
      let accountKey = nonEmptyTrimmed(machineKey)
        ?? deviceId.flatMap { id in AccountService.shared.machine(forFleetKey: HiddenMachineStore.fleetKey(deviceId: id))?.machineKey }
      let fleetKey: String? = {
        if let deviceId = nonEmptyTrimmed(deviceId) { return HiddenMachineStore.fleetKey(deviceId: deviceId) }
        if let accountKey { return cloudFleetKey(accountMachineKey: accountKey) }
        return nil
      }()
      let live = fleetKey.map(botFleetKeyIsLive) ?? false
      return BotHomeView(kind: .cloud, label: Brand.cloudName, fleetKey: fleetKey, live: live, offline: false, resting: !live, accountMachineKey: accountKey)
    }
  }

  /// As the screens show it: a call to a home that is dialed again after a
  /// return to the app waits for that dial.
  private func botFleetKeyIsLive(_ fleetKey: String) -> Bool {
    if fleetKey == workspaceMachineKey { return canAskForLiveRequests() }
    return machineFleet?.isLive(fleetKey) == true
  }

  /// One machine's sentence when a scout's own computer can't be reached.
  func botOfflineMessage(_ bot: BotSummary) -> String {
    let view = botHomeView(bot)
    return "\(view.offlineSentence). \(bot.name) lives there, so it answers once that computer is \(view.awake ? "connected" : "back")."
  }

  /// A scout's computer this phone never connected to: pairs it from the account, as an open
  /// project does for its copies, so the fleet can dial it. Answers why it could not, or nil
  /// (paired, or there is nothing to pair).
  func pairBotHomeIfNew(fleetKey: String) async -> String? {
    guard fleetKey != workspaceMachineKey, machineFleet?.connection(for: fleetKey) == nil,
          let machine = AccountService.shared.machine(forFleetKey: fleetKey), machine.online,
          let authorization = AccountService.shared.currentPairingAuthorization else { return nil }
    switch await pairAccountMachineAlongside(machine, authorization: authorization, keepConnected: false) {
    case .success: return nil
    case .failure(let failure): return failure.message
    }
  }

  // MARK: bots.call

  /// Read-only or non-waking `bots.call` methods that must NEVER wake a resting
  /// DAEX Cloud scout computer (mirrors desktop `BOTS_CALL_NON_WAKING_METHODS`).
  /// Intentional user actions (Stop, sending files, dismissing a pending card) are omitted so they wake.
  private static let nonWakingBotCallMethods: Set<String> = [
    "getState", "getIdentity", "getMemory", "getSkill", "searchMemoryArchive",
    "getNeeds", "getAttention", "computerView", "previewSystemPrompt",
    "listEventTriggers", "listRoutines", "getActivity", "ensureSession",
    "chat.list", "chat.getSummary", "chat.read", "chat.getTranscript",
    "chat.getEventHistory", "chat.getEventHistoryPage", "chat.pendingInputs",
    "chat.models", "chat.modelCatalog", "chat.slashCommands", "chat.streamEvents",
    "chat.listScheduledWork", "chat.listEventWaits", "chat.getFallbackChain", "chat.listChildren",
    "chat.getImageDataUrl", "chat.getContextUsage", "chat.listOutputs",
    "chat.listProof", "chat.readProof",
    "chat.cancelStart",
    "chat.heldStart", "chat.terminalResize",
    "chat.terminalDispose", "chat.warmupModel", "chat.prewarmDraft",
  ]

  /// Provisioning a scout's DAEX Cloud computer through a connected Mac can take
  /// several minutes (matching desktop `BOTS_CALL_START_SCOUT_TIMEOUT_MS`).
  static let startScoutTimeoutNanoseconds: UInt64 = 12 * 60 * 1_000_000_000

  /// Sends one `bots.call` to the scout's home and answers what it answered.
  ///
  /// - Its own computer, connected: runtime-scoped sync to that machine (the
  ///   workspace one, or another machine's live link). Not connected: "<name>
  ///   is offline", never a call somewhere else.
  /// - DAEX Cloud: a plain-text `chat.send` or `chat.steer` to a resting computer
  ///   goes to the account's queue (it wakes the computer); read-only/non-waking
  ///   methods never wake a resting computer unless `allowWake: true` is explicitly
  ///   passed; explicit writes wake it, wait for its link, then go there.
  /// - A new cloud scout with no computer yet: `chat.startScout` and
  ///   `chat.cancelStart`, which any live brain takes (it queues or cancels the
  ///   message and starts the computer).
  func botsCall(
    _ bot: BotSummary,
    method: String,
    args: [String: Any] = [:],
    timeoutNanoseconds: UInt64? = nil,
    allowWake: Bool? = nil,
    /// False during a voice call: one slow answer must not drop the connection the call runs on.
    disconnectOnTimeout: Bool = true,
    /// For the first messages of a new cloud scout that another computer's brain
    /// keeps: to that brain, also once the scout's own computer is known.
    toStartingBrain: Bool = false
  ) async throws -> Any {
    let payload: [String: Any] = ["botId": bot.id, "method": method, "args": args]
    if let fleetKey = botHomeView(bot).fleetKey {
      // A home dialed again after a return to the app may be gone or asleep:
      // that dial says which way below the call takes.
      try await waitForResumingLink(
        targetProjectId: syncFleetMarkedProjectId(machineKey: fleetKey, projectId: ""),
        actsInOpenProject: false
      )
    }
    let isStartScout = method == "chat.startScout"
    let effectiveTimeout = timeoutNanoseconds ?? (isStartScout ? Self.startScoutTimeoutNanoseconds : nil)
    let effectiveDisconnectOnTimeout = disconnectOnTimeout && !isStartScout
    let view = botHomeView(bot)
    switch view.kind {
    case .none:
      throw BotRegistryRefusal(message: "\(Brand.name) doesn't know which computer \(bot.name) lives on, so it sent nothing. Choose its home in its settings.")
    case .machine:
      guard let fleetKey = view.fleetKey, view.live else { throw BotRegistryRefusal(message: botOfflineMessage(bot)) }
      return try await sendBotsCall(payload, fleetKey: fleetKey, timeoutNanoseconds: effectiveTimeout, disconnectOnTimeout: effectiveDisconnectOnTimeout)
    case .cloud:
      if toStartingBrain, let answer = try await callStartingBrain(bot, ownKey: view.fleetKey, method: method, payload: payload, timeoutNanoseconds: effectiveTimeout, disconnectOnTimeout: effectiveDisconnectOnTimeout) {
        return answer
      }
      if let fleetKey = view.fleetKey, view.live {
        return try await sendBotsCall(payload, fleetKey: fleetKey, timeoutNanoseconds: effectiveTimeout, disconnectOnTimeout: effectiveDisconnectOnTimeout)
      }
      if (method == "chat.send" || method == "chat.steer"), let queued = try await queueBotCloudSend(bot, view: view, args: args) {
        return queued
      }
      let mayWake = allowWake ?? !Self.nonWakingBotCallMethods.contains(method)
      if let fleetKey = view.fleetKey {
        guard mayWake else {
          throw BotRegistryRefusal(message: "\(bot.name)'s \(Brand.cloudName) computer is resting.")
        }
        let reason: CloudWakeReason = method.hasPrefix("chat.") ? .userMessage : .userCommand
        let connected = await wakeCloudComputer(fleetKey: fleetKey, reason: reason)
        if connected || botFleetKeyIsLive(fleetKey) {
          return try await sendBotsCall(payload, fleetKey: fleetKey, timeoutNanoseconds: effectiveTimeout, disconnectOnTimeout: effectiveDisconnectOnTimeout)
        }
        throw BotRegistryRefusal(message: cloudWakeFailure(fleetKey: fleetKey) ?? "\(bot.name)'s \(Brand.cloudName) computer is starting. Try again in a minute.")
      }
      // No computer yet: start or cancel through any live brain.
      if method == "chat.startScout" || method == "chat.cancelStart",
         let answer = try await callStartingBrain(bot, ownKey: nil, method: method, payload: payload, timeoutNanoseconds: effectiveTimeout, disconnectOnTimeout: effectiveDisconnectOnTimeout) {
        return answer
      }
      throw BotRegistryRefusal(message: "\(bot.name)'s \(Brand.cloudName) computer is starting. Its chat opens once it's up.")
    }
  }

  /// The computer whose brain took a new cloud scout's first message, by scout
  /// id: it keeps that scout's messages until the scout's own computer is up.
  /// Stored, so that a later message finds it after a restart of the app.
  private var botStartMachineKeys: [String: String] {
    get { UserDefaults.standard.dictionary(forKey: "ade.bots.startMachineKeys") as? [String: String] ?? [:] }
    set { UserDefaults.standard.set(newValue, forKey: "ade.bots.startMachineKeys") }
  }

  /// Whether the brain that takes this new cloud scout's next first message
  /// keeps the earlier ones: false when that one is away or not known. Nil when
  /// no brain but the scout's own computer is connected.
  func startingBrainKeepsEarlier(_ bot: BotSummary) -> Bool? {
    let ownKey = botHomeView(bot).fleetKey
    let brains = liveBotsBrains().filter { $0 != ownKey }
    guard !brains.isEmpty else { return nil }
    return botStartMachineKeys[bot.id].map(brains.contains) ?? false
  }

  /// One call to the brain that keeps a new cloud scout's first messages, never
  /// the scout's own computer (`ownKey`), which knows nothing of them. Nil when
  /// no such brain is connected. A cancel goes to every connected brain: more
  /// than one can keep a message (the first was away for a while), and it does
  /// nothing on one that keeps none.
  private func callStartingBrain(
    _ bot: BotSummary, ownKey: String?, method: String, payload: [String: Any],
    timeoutNanoseconds: UInt64?, disconnectOnTimeout: Bool
  ) async throws -> Any? {
    let brains = liveBotsBrains().filter { $0 != ownKey }
    guard let brain = brains.first(where: { $0 == botStartMachineKeys[bot.id] }) ?? brains.first else { return nil }
    if method == "chat.startScout" {
      botStartMachineKeys[bot.id] = brain
      return try await sendBotsCall(payload, fleetKey: brain, timeoutNanoseconds: timeoutNanoseconds, disconnectOnTimeout: disconnectOnTimeout)
    }
    var answer: Any?
    var failure: Error?
    for key in [brain] + brains.filter({ $0 != brain }) {
      do {
        let taken = try await sendBotsCall(payload, fleetKey: key, timeoutNanoseconds: timeoutNanoseconds, disconnectOnTimeout: disconnectOnTimeout)
        answer = answer ?? taken
      } catch {
        failure = failure ?? error
      }
    }
    if let failure { throw failure }
    return answer
  }

  /// Decodes a `bots.call` answer.
  func botsCall<T: Decodable>(_ bot: BotSummary, method: String, args: [String: Any] = [:], as type: T.Type) async throws -> T {
    let raw = try await botsCall(bot, method: method, args: args)
    let data = try JSONSerialization.data(withJSONObject: raw, options: [.fragmentsAllowed])
    return try JSONDecoder().decode(T.self, from: data)
  }

  /// A card answer the scout's home refused as "only the user can answer it".
  /// Every call from this phone is the person's own, and a current home lets
  /// the person answer those cards; a home that refuses predates that, so the
  /// agent-facing words would be wrong here (desktop `botCallRouter.ts`).
  private static let userOnlyCardRefusal = "so only the user can answer it"

  private func sendBotsCall(_ payload: [String: Any], fleetKey: String, timeoutNanoseconds: UInt64?, disconnectOnTimeout: Bool = true) async throws -> Any {
    do {
      return try await sendBotsCallUnmapped(payload, fleetKey: fleetKey, timeoutNanoseconds: timeoutNanoseconds, disconnectOnTimeout: disconnectOnTimeout)
    } catch let error where error.localizedDescription.contains(Self.userOnlyCardRefusal) {
      throw BotRegistryRefusal(message: "\(Brand.name) on that computer is too old to take your answer to this card. Update it, then answer again.")
    }
  }

  private func sendBotsCallUnmapped(_ payload: [String: Any], fleetKey: String, timeoutNanoseconds: UInt64?, disconnectOnTimeout: Bool = true) async throws -> Any {
    if fleetKey == workspaceMachineKey {
      return try await sendCommand(
        action: "bots.call",
        args: payload,
        disconnectOnTimeout: disconnectOnTimeout,
        timeoutNanoseconds: timeoutNanoseconds,
        attemptedLiveFailurePolicy: .preserveForManualRetry,
        queueWhenOffline: false
      )
    }
    return try await sendCommand(
      action: "bots.call",
      args: payload,
      disconnectOnTimeout: disconnectOnTimeout,
      timeoutNanoseconds: timeoutNanoseconds,
      targetProjectId: syncFleetMarkedProjectId(machineKey: fleetKey, projectId: ""),
      attemptedLiveFailurePolicy: .preserveForManualRetry,
      queueWhenOffline: false
    )
  }

  /// Whether any connected brain can take a new cloud scout's first message
  /// (it queues the message and starts the scout's computer).
  var hasLiveBotsBrain: Bool { !liveBotsBrains().isEmpty }

  /// The machine key a scout's chat is filed under on this phone: its home's
  /// live link, or for a resting DAEX Cloud home the key the saved-copy reads
  /// know as a cloud computer (so the transcript comes from the account and a
  /// send goes to the account's queue). Nil while there is no computer.
  func botChatFleetKey(_ view: BotHomeView) -> String? {
    guard let fleetKey = view.fleetKey else {
      return view.accountMachineKey.map { cloudSavedFleetKey(accountMachineKey: $0) }
    }
    if view.kind == .cloud, !view.live, !isCloudFleetKey(fleetKey), let accountKey = view.accountMachineKey {
      return cloudSavedFleetKey(accountMachineKey: accountKey)
    }
    return fleetKey
  }

  /// The live brains that serve `bots.call`: the workspace owner first.
  private func liveBotsBrains() -> [String] {
    let projectLink = workspaceMachineKey.flatMap { canAskForLiveRequests() && supportsRemoteAction("bots.call") ? $0 : nil }
    let others = (machineFleet?.liveMachineKeys ?? []).filter {
      $0 != projectLink && machineFleet?.connection(for: $0)?.supportsAction("bots.call") == true
    }
    return (projectLink.map { [$0] } ?? []) + others
  }

  /// A plain send for a resting cloud scout, through the account's queue.
  /// Nil when the queue can't carry it (attachments, options, no chat yet).
  /// `heldForNewComputer`: its computer was deleted, so this phone holds the
  /// message until the new one is up; nothing else has it.
  private func queueBotCloudSend(_ bot: BotSummary, view: BotHomeView, args: [String: Any]) async throws -> Any? {
    guard let accountKey = view.accountMachineKey,
          let chatId = nonEmptyTrimmed(bot.status?.sessionId),
          let text = args["text"] as? String, !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    else { return nil }
    let extras = args.filter { $0.key != "text" && $0.key != "sessionId" && $0.key != "clientSendId" && !($0.value is NSNull) }
    guard extras.isEmpty else { return nil }
    let messageId = (args["clientSendId"] as? String) ?? UUID().uuidString
    switch await AccountCloudStore.shared.queueSend(machineKey: accountKey, chatId: chatId, messageId: messageId, text: text, isBotChat: true, using: self) {
    case .queued:
      return ["queued": true, "messageId": messageId, "wake": ["state": "waking", "launchId": NSNull()]]
    case .botComputerGone:
      try await relaunchDeletedCloudBot(bot, text: text, clientSendId: messageId)
      let launchValue: Any = BotsStore.shared.heldFirstMessage(for: bot.id)?.launchId ?? NSNull()
      return ["queued": true, "messageId": messageId, "heldForNewComputer": true, "wake": ["state": "launching", "launchId": launchValue]]
    case .refused(let message), .failed(let message):
      throw BotRegistryRefusal(message: message)
    case .routeMissing:
      return nil
    }
  }

  /// Builds the `POST /cloud/launches` body for a scout's DAEX Cloud computer.
  /// Person-made scouts include `adProof` keyed to the launch and message id so
  /// Pricing v3 allows Free Small starts at 0 credits.
  static func botCloudLaunchBody(
    botId: String,
    name: String,
    projectOrigin: String?,
    madeByPerson: Bool,
    launchId: String,
    clientSendId: String?,
    sizeId: String? = nil,
    in sizes: [CloudPhoneTier] = []
  ) -> RemoteJSONValue {
    var botBody: [String: RemoteJSONValue] = ["botId": .string(botId), "name": .string(name)]
    if let origin = projectOrigin.flatMap({ nonEmptyTrimmed($0) }) { botBody["projectOrigin"] = .string(origin) }
    var body: [String: RemoteJSONValue] = [
      "launchId": .string(launchId),
      "kind": .string("bot"),
      "bot": .object(botBody),
    ]
    body.merge(cloudSizeFields(sizeId, in: sizes, orNearest: true).mapValues(RemoteJSONValue.string)) { _, asked in asked }
    if madeByPerson {
      body["madeBy"] = .object(["kind": .string("person")])
      if let messageId = nonEmptyTrimmed(clientSendId) {
        body["adProof"] = .object([
          "chatId": .string(launchId),
          "messageId": .string(messageId),
        ])
      }
    }
    return .object(body)
  }

  /// Starts a cloud scout's own computer from the phone (`POST /cloud/launches`,
  /// `kind: "bot"`). One live computer per scout: the server answers the
  /// scout's live launch for a second start.
  @discardableResult
  func startBotCloudComputer(
    _ bot: BotSummary,
    launchId: String = UUID().uuidString.lowercased(),
    clientSendId: String? = nil
  ) async throws -> CloudLaunchRecord {
    guard let client = await cloudServerClient() else {
      throw BotRegistryRefusal(message: cloudSignInProblem("start \(bot.name)'s \(Brand.cloudName) computer"))
    }
    let body = Self.botCloudLaunchBody(
      botId: bot.id,
      name: bot.name,
      projectOrigin: bot.project?.origin,
      madeByPerson: bot.record.createdBy == .person,
      launchId: launchId,
      clientSendId: clientSendId,
      sizeId: bot.home?.cloudSizeId,
      in: AccountCloudStore.shared.allSizes
    )
    return try await client.startLaunch(body)
  }

  /// Replaces a scout's deleted cloud computer (C1): clears its stale home
  /// target to an unassigned cloud home, holds the message on disk, and starts
  /// a fresh `kind: "bot"` launch so the new computer claims the scout.
  func relaunchDeletedCloudBot(_ bot: BotSummary, text: String, clientSendId: String) async throws {
    let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else {
      throw BotRegistryRefusal(message: "\(bot.name)'s \(Brand.cloudName) computer isn't there. Send a text message to start a new computer.")
    }
    let tooMany = BotRegistryRefusal(message: "At most \(BotsStore.maxHeldFirstMessagesPerBot) messages can wait while the computer starts.")
    guard BotsStore.shared.canWait(clientSendId, for: bot.id) else { throw tooMany }
    let launchId = UUID().uuidString.lowercased()
    try await BotsStore.shared.write(BotRegistryWrite(
      part: .home,
      botId: bot.id,
      value: BotHome.cloud(instanceId: nil, deviceId: nil, machineKey: nil, name: nil, sizeId: bot.home?.cloudSizeId, chosenAt: BotRegistry.nowISO()).json
    ))
    guard BotsStore.shared.holdFirstMessage(trimmed, for: bot.id, launchId: launchId, clientSendId: clientSendId) else { throw tooMany }
    BotsStore.shared.noteNewFirstMessageStart(launchId: launchId, for: bot.id)
    do {
      let record = try await startBotCloudComputer(bot, launchId: launchId, clientSendId: clientSendId)
      BotsStore.shared.updateFirstMessageLaunchId(record.launchId, for: bot.id)
    } catch {
      if case .computerLimit(let limit)? = error as? CloudServerClient.Failure {
        CloudLaneActions.shared.showComputerLimit(limit)
      }
      BotsStore.shared.noteFirstMessageFailure(cloudServerFailureMessage(error), for: bot.id)
    }
  }

  // MARK: The project's CTO

  /// The open project's CTO scout id (`ctoBotIdFor(ctoBotScopeFor(...))`), or
  /// nil when neither an origin nor this machine's ids are known.
  var activeProjectCtoBotId: String? {
    let deviceId = workspaceMachineKey.flatMap { HiddenMachineStore.identity(fromFleetKey: $0) }
    guard let scope = BotRegistry.ctoScope(origin: activeProjectGitOriginUrl, deviceId: deviceId, projectId: activeProjectId) else { return nil }
    return BotRegistry.ctoBotId(scope: scope)
  }
}

// MARK: - Choices for a new scout

/// One "where it lives" choice: one of the person's computers, or DAEX Cloud.
struct BotHomeChoice: Identifiable, Equatable {
  var id: String
  var name: String
  var symbol: String
  var live: Bool
  var isCloud: Bool
  /// The computer's account identity; nil for DAEX Cloud.
  var deviceId: String?
  /// Why it can't be picked now (the server's sentence for DAEX Cloud), or nil.
  var refusal: String?

  /// `cloudSizeId`: the size its DAEX Cloud computer starts at; unused for a person's computer.
  func home(cloudSizeId: String? = nil, now: String = BotRegistry.nowISO()) -> BotHome {
    if isCloud { return .cloud(instanceId: nil, deviceId: nil, machineKey: nil, name: nil, sizeId: cloudSizeId, chosenAt: now) }
    return .machine(deviceId: deviceId ?? "", name: name, hostname: nil, chosenAt: now)
  }
}

/// One "project" choice: the repository a scout starts lanes in by default.
struct BotProjectChoice: Identifiable, Equatable {
  var id: String
  var name: String
  var origin: String?
}

extension SyncService {
  /// The computers a scout can live on: this tab's machine, then the fleet's
  /// (connected first), then DAEX Cloud. A machine with no account identity
  /// can't be a home, so it is left out. Reads local state only.
  func botHomeChoices(fleet: MachineFleet) -> [BotHomeChoice] {
    var choices: [BotHomeChoice] = []
    var seen = Set<String>()
    if let projectLink = workspaceMachineKey, !isCloudFleetKey(projectLink),
       let deviceId = HiddenMachineStore.identity(fromFleetKey: projectLink)
        ?? nonEmptyTrimmed(activeHostProfile?.hostIdentity ?? activeHostProfile?.lastHostDeviceId) {
      seen.insert(deviceId.lowercased())
      choices.append(BotHomeChoice(
        id: "machine:\(deviceId.lowercased())",
        name: workspaceMachineDisplayName,
        symbol: machineSymbol(machineKey: projectLink, name: workspaceMachineDisplayName),
        live: canAskForLiveRequests(),
        isCloud: false,
        deviceId: deviceId
      ))
    }
    let others = fleet.machines.compactMap { machine -> BotHomeChoice? in
      guard !isCloudFleetKey(machine.machineKey),
            let deviceId = HiddenMachineStore.identity(fromFleetKey: machine.machineKey),
            !seen.contains(deviceId.lowercased()) else { return nil }
      return BotHomeChoice(
        id: "machine:\(deviceId.lowercased())",
        name: machine.name,
        symbol: machineSymbol(machineKey: machine.machineKey, name: machine.name),
        live: fleet.isLive(machine.machineKey),
        isCloud: false,
        deviceId: deviceId
      )
    }
    choices += others.filter(\.live) + others.filter { !$0.live }
    let cloud = workNewChatCloudOption()
    choices.append(BotHomeChoice(
      id: "cloud",
      name: Brand.cloudName,
      symbol: "cloud",
      live: true,
      isCloud: true,
      deviceId: nil,
      refusal: cloud.refusal
    ))
    return choices
  }

  /// The projects a scout can default to: the open one first, then the rest
  /// with a known origin. Local state only.
  var botProjectChoices: [BotProjectChoice] {
    var out: [BotProjectChoice] = []
    var seen = Set<String>()
    let ordered = projects.sorted { lhs, rhs in
      if lhs.id == activeProjectId { return true }
      if rhs.id == activeProjectId { return false }
      return lhs.displayName.localizedCaseInsensitiveCompare(rhs.displayName) == .orderedAscending
    }
    for project in ordered {
      let origin = nonEmptyTrimmed(rosterProject(for: project)?.repoOriginUrl)
        ?? {
          guard let owner = nonEmptyTrimmed(project.repoOwner), let name = nonEmptyTrimmed(project.repoName) else { return nil }
          return "https://github.com/\(owner)/\(name)"
        }()
      guard let origin, let key = BotRegistry.accountRepoScopeKey(origin), !seen.contains(key) else { continue }
      seen.insert(key)
      out.append(BotProjectChoice(id: key, name: project.displayName, origin: origin))
    }
    return out
  }
}

// MARK: - The store

/// A new cloud scout's first message, held on this phone until its computer is up.
struct HeldFirstMessage: Codable, Equatable, Identifiable {
  var owner: String
  var botId: String
  var text: String
  var heldAt: String
  var launchId: String? = nil
  var clientSendId: String? = nil
  var failureMessage: String? = nil

  var id: String { nonEmptyTrimmed(clientSendId) ?? "\(botId)|\(heldAt)|\(text)" }
}

/// Normal cloud-chat progress phrases for a scout whose cloud computer is starting or waking.
func botCloudStartingPhrase(botName: String, hasComputer: Bool, launchState: String?, isLive: Bool) -> String {
  if isLive { return "Starting \(botName)…" }
  if launchState == "done" || launchState == "running" || launchState == "joined" {
    return "Computer is awake · connecting…"
  }
  return hasComputer ? "Waking the computer…" : "Starting a new computer…"
}

/// The account's scouts, read from the relay. Account data: dropped on a
/// sign-out or a change of account (`SyncService.clearCloudServerCache`).
@MainActor
final class BotsStore: ObservableObject {
  static let shared = BotsStore()

  @Published private(set) var registry = BotRegistryParse() {
    didSet { if isMade { noteScoutChats() } }
  }
  /// False while `init` restores the cache: nothing may reach `shared` then.
  private var isMade = false
  /// The account's scouts were read this launch. A read that failed leaves it as it was: `lastError` says why.
  @Published private(set) var loaded = false
  @Published private(set) var loading = false
  @Published private(set) var lastError: String?
  /// First messages of new cloud scouts whose computer was not up yet. Kept on
  /// disk so an app quit loses none, tagged with the account that wrote them.
  @Published private(set) var heldFirstMessages: [HeldFirstMessage] = BotsStore.readHeld()
  /// First messages a connected brain took for a new cloud scout (that brain
  /// keeps and sends them, not this phone), kept only to show them "on its
  /// way" until the scout's chat exists, so a reopened page never asks again.
  @Published private(set) var sentFirstMessages: [HeldFirstMessage] = BotsStore.readHeld(key: BotsStore.sentKey)

  /// The list on screen came from this phone's cache (the account read has
  /// not answered yet): shown at once on a cold launch, refreshed behind it.
  @Published private(set) var restoredFromCache = false

  private var rows: [BotRegistryRowInput] = []
  private var generation = 0
  private var readTask: Task<Void, Never>?
  /// Counts the reads that ended, well or not (`loadOnce`).
  private var readsEnded = 0
  private var cacheSaveTask: Task<Void, Never>?
  private let client = BotRegistryClient()
  /// When set (unit tests only), overrides the signed-in account id and keeps
  /// held-message storage in memory without touching `UserDefaults`.
  private let heldMessageOwnerOverride: String?

  init() {
    heldMessageOwnerOverride = nil
    restoreCache()
    isMade = true
    // On the next turn, when the sync service exists too.
    Task { noteScoutChats() }
  }

  /// Isolated store for unit tests covering held-message ordering and limits.
  init(testingOwner: String) {
    heldMessageOwnerOverride = testingOwner
    heldFirstMessages = []
    sentFirstMessages = []
    isMade = true
  }

  private var currentHeldOwner: String? {
    #if DEBUG
    if fixtureMode { return "fixture" }
    #endif
    if let owner = heldMessageOwnerOverride ?? AccountService.shared.identity?.userId { return owner }
    // A launch shows this account's saved scouts before its session is read
    // (`restoreCache`), so its waiting messages show then too.
    guard AccountService.shared.phase == .loading else { return nil }
    return UserDefaults.standard.string(forKey: AccountService.localDataOwnerKey).flatMap(nonEmptyTrimmed)
  }

  /// Every list leaves out the scouts' own chats (`knownIdentitySessionIds`).
  private func noteScoutChats() {
    SyncService.shared?.noteIdentityChats(registry.bots.compactMap { $0.status?.sessionId })
  }

  var bots: [BotSummary] { registry.bots }

  func bot(_ id: String) -> BotSummary? {
    let own = registry.merged[id] ?? id
    return registry.bots.first { $0.id == own }
  }

  /// The scout that lives on the cloud computer named by `instanceId` or
  /// `machineKey`, if any.
  func cloudScout(instanceId: String?, machineKey: String?) -> BotSummary? {
    let cleanInstance = nonEmptyTrimmed(instanceId)
    let cleanKey = nonEmptyTrimmed(machineKey)?.lowercased()
    guard cleanInstance != nil || cleanKey != nil else { return nil }
    return registry.bots.first { bot in
      guard case let .cloud(botInstance, _, botKey, _, _, _) = bot.home else { return false }
      if let cleanInstance, let botInstance = nonEmptyTrimmed(botInstance), botInstance == cleanInstance {
        return true
      }
      if let cleanKey, let botKey = nonEmptyTrimmed(botKey)?.lowercased(), botKey == cleanKey {
        return true
      }
      return false
    }
  }

  /// Whether a computer is surely no scout's, so it may be deleted on its own: a scout's goes with
  /// its scout. No until the account's scouts are read, and after a read that failed. `botId` is
  /// the scout the account server says it was made for.
  func surelyNoScout(instanceId: String, machineKey: String?, botId: String?) -> Bool {
    botId == nil && loaded && lastError == nil && cloudScout(instanceId: instanceId, machineKey: machineKey) == nil
  }

  /// Short note when a person is about to remove a computer that hosts one or
  /// more scouts. Matches desktop `scoutsLivingOnDeviceWarning`.
  func scoutsLivingOnDeviceWarning(_ deviceId: String?) -> String? {
    guard let id = deviceId?.trimmingCharacters(in: .whitespacesAndNewlines), !id.isEmpty else {
      return nil
    }
    var count = 0
    for bot in registry.bots {
      if case let .machine(homeDeviceId, _, _, _) = bot.home,
         homeDeviceId.trimmingCharacters(in: .whitespacesAndNewlines) == id {
        count += 1
      }
    }
    if count == 0 { return nil }
    let singular = Brand.botNoun.lowercased()
    let plural = Brand.botsNoun.lowercased()
    return count == 1
      ? "1 \(singular) lives on this computer and will pause until you move it."
      : "\(count) \(plural) live on this computer and will pause until you move them."
  }

  /// Scouts with a badge: what the tab counts.
  var attentionCount: Int { registry.bots.filter { $0.badges.needsYou || $0.badges.unread }.count }
  var needsYouCount: Int { registry.bots.filter { $0.badges.needsYou }.count }

  // MARK: Opening a scout's chat

  private struct Opening {
    let fleetKey: String
    let task: Task<AgentChatSessionSummary, Error>
  }
  private var openings: [String: Opening] = [:]

  /// Opens the scout's chat on its live home. It runs on when its page closes:
  /// a message sent meanwhile waits for it.
  func openChat(_ bot: BotSummary, fleetKey: String, sync: SyncService) async throws -> AgentChatSessionSummary {
    if let running = openings[bot.id], running.fleetKey == fleetKey { return try await running.task.value }
    let task = Task { @MainActor () throws -> AgentChatSessionSummary in
      defer { if openings[bot.id]?.fleetKey == fleetKey { openings[bot.id] = nil } }
      var args: [String: Any] = [:]
      if let modelId = bot.brain?.modelId { args["modelId"] = modelId }
      if let effort = bot.brain?.reasoningEffort { args["reasoningEffort"] = effort }
      // A short first try, then one longer one for a home whose scouts
      // scope is still starting. A refusal is the answer: never retried.
      let timeouts: [UInt64] = [Self.ensureSessionFirstTimeout, Self.ensureSessionRetryTimeout]
      for (index, timeout) in timeouts.enumerated() {
        do {
          let raw = try await sync.botsCall(bot, method: "ensureSession", args: args, timeoutNanoseconds: timeout)
          guard let summary = botSessionSummary(from: raw, bot: bot) else {
            throw BotRegistryRefusal(message: "The \(Brand.botNoun)'s chat didn't open.")
          }
          // Now that the home has ensured this scout's session locally, re-subscribe
          // if the stream accepted an empty snapshot before the scout was local.
          BotChatStreams.shared.resubscribeIfEmptyLive(botId: bot.id)
          return summary
        } catch let refusal as BotRegistryRefusal {
          throw refusal
        } catch {
          if index == timeouts.count - 1 || Task.isCancelled { throw error }
          try? await Task.sleep(nanoseconds: 400_000_000)
        }
      }
      throw BotRegistryRefusal(message: "The \(Brand.botNoun)'s chat didn't open.")
    }
    openings[bot.id] = Opening(fleetKey: fleetKey, task: task)
    return try await task.value
  }

  private static let ensureSessionFirstTimeout: UInt64 = 8_000_000_000
  private static let ensureSessionRetryTimeout: UInt64 = 15_000_000_000

  /// Waits while the scout's chat is being opened; returns at once otherwise.
  /// A scout whose chat already exists (its status names it) never waits: a
  /// send goes to that chat while the open runs behind it.
  func chatOpening(_ botId: String) async {
    if nonEmptyTrimmed(bot(botId)?.status?.sessionId) != nil { return }
    _ = try? await openings[botId]?.task.value
  }

  /// Reads the registry. One read at a time; a read for an older account lands nowhere.
  func reload() async {
    #if DEBUG
    if fixtureMode { return }
    #endif
    if let readTask { await readTask.value; return }
    restoreCache()
    let started = generation
    // Every return to the app reads the list again, and most answers are the
    // list on screen. `loading` is drawn only for a first read and a retry, and
    // an equal value would still redraw every screen that watches this object.
    if !loaded || lastError != nil { loading = true }
    let task = Task { @MainActor in
      defer {
        readsEnded += 1
        if loading { loading = false }
        // Cleared before anyone awaiting it resumes, so a read asked for
        // after this one ends always starts a new one.
        if started == generation { readTask = nil }
      }
      do {
        let fresh = try await client.readAll()
        guard started == generation else { return }
        apply(rows: BotRegistry.keepingNewestStatus(held: rows, next: fresh))
        if lastError != nil { lastError = nil }
        if !loaded { loaded = true }
      } catch {
        guard started == generation else { return }
        let message = error.localizedDescription
        if lastError != message { lastError = message }
      }
    }
    readTask = task
    await task.value
  }

  /// Reads the registry after something changed it on the server: a read already out may have started before.
  func reloadAfterChange() async {
    await readTask?.value
    await reload()
  }

  /// Reads the registry when this launch has not yet (events keep it current
  /// after that). Waits a short time: a slow account must not hold up the caller,
  /// and a read that failed ends the wait.
  func loadOnce() async {
    guard !loaded else { return }
    let ended = readsEnded
    Task { await reload() }
    let clock = ContinuousClock()
    let deadline = clock.now.advanced(by: .seconds(3))
    while !loaded, readsEnded == ended, clock.now < deadline, !Task.isCancelled {
      try? await Task.sleep(for: .milliseconds(100))
    }
  }

  // MARK: Live changes (`bots_event`)

  private var eventReadTask: Task<Void, Never>?

  /// A `bots_event` from any machine the phone is connected to. `status`
  /// (from a scout that machine hosts) updates that one row in place;
  /// `registry` (or a status for a scout this phone does not know yet) reads
  /// the list again, debounced. The reads on appear and foreground stay.
  func handleEvent(_ payload: Any) {
    guard let event = payload as? [String: Any], let kind = event["kind"] as? String else { return }
    #if DEBUG
    if fixtureMode { return }
    #endif
    // Never read yet (the Scouts tab was not opened): its first read covers it.
    guard loaded || lastError != nil || readTask != nil || restoredFromCache else { return }
    if kind == "status",
       let botId = event["botId"] as? String,
       let status = event["status"] as? [String: Any],
       applyStatus(botId: botId, status: status) {
      return
    }
    guard kind == "registry" || kind == "status" else { return }
    scheduleEventRead()
  }

  /// Puts one scout's new status row in place. False when the row can't be
  /// placed (an unknown scout, an unreadable status): the caller reads again.
  private func applyStatus(botId: String, status: [String: Any]) -> Bool {
    guard loaded || restoredFromCache, BotRegistry.isBotId(botId), let held = bot(botId) else { return false }
    let incomingAt = (status["updatedAt"] as? String).flatMap(BotRegistry.parseISODate)
    // A status older than the one shown (events from two sockets can cross) changes nothing.
    if let heldStatus = held.status, let heldAt = BotRegistry.parseISODate(heldStatus.updatedAt),
       let incomingAt, incomingAt < heldAt {
      return true
    }
    let key = BotRegistry.settingKey(.status, botId)
    let next = rows.filter { $0.key != key } + [BotRegistryRowInput(
      scope: BotRegistry.scope,
      key: key,
      value: status,
      updatedAt: (status["updatedAt"] as? String) ?? BotRegistry.nowISO()
    )]
    // The scout on screen: only its row changes, no read of the whole list.
    if held.id == botId, registry.merged[botId] == nil,
       let index = registry.bots.firstIndex(where: { $0.id == botId }) {
      guard let parsedStatus = BotRegistry.statusValue(status) else { return false }
      rows = next
      if registry.bots[index].status != parsedStatus {
        var patched = registry
        patched.bots[index].status = parsedStatus
        registry = patched
      }
      scheduleCacheSave()
      BotChatStreams.shared.resubscribeIfEmptyLive(botId: botId)
      return true
    }
    let parsed = BotRegistry.parse(next)
    guard parsed.bots.first(where: { $0.id == botId })?.status != nil else { return false }
    rows = next
    if registry != parsed { registry = parsed }
    scheduleCacheSave()
    BotChatStreams.shared.resubscribeIfEmptyLive(botId: botId)
    return true
  }

  /// Several changes in a row become one read.
  private func scheduleEventRead() {
    eventReadTask?.cancel()
    let started = generation
    eventReadTask = Task { @MainActor [weak self] in
      try? await Task.sleep(nanoseconds: 750_000_000)
      guard let self, !Task.isCancelled, started == self.generation else { return }
      self.eventReadTask = nil
      // A read that started before the change may not hold it: wait for it, then read.
      if let running = self.readTask { await running.value }
      guard started == self.generation else { return }
      await self.reload()
    }
  }

  /// A sign-out or another account: the last account's scouts go, on screen too.
  func reset() {
    generation &+= 1
    readTask?.cancel()
    readTask = nil
    cacheSaveTask?.cancel()
    cacheSaveTask = nil
    restoredFromCache = false
    Self.removeCache()
    eventReadTask?.cancel()
    eventReadTask = nil
    rows = []
    registry = BotRegistryParse()
    loaded = false
    lastError = nil
    pinError = nil
    heldFirstMessages = []
    Self.writeHeld([])
    sentFirstMessages = []
    Self.writeHeld([], key: Self.sentKey)
  }

  private func apply(rows next: [BotRegistryRowInput], fromCache: Bool = false) {
    rows = next.filter { $0.scope == BotRegistry.scope && $0.key.hasPrefix(BotRegistry.keyPrefix) }
      + next.filter { $0.key == "cto.homeMachine" }
    let parsed = BotRegistry.parse(rows)
    if registry != parsed { registry = parsed }
    if restoredFromCache != fromCache { restoredFromCache = fromCache }
    guard !fromCache else { return }
    dropDeliveredSentMessages()
    scheduleCacheSave()
    // A home may have changed or resolved the scout locally: open scout chats
    // recheck their link and re-subscribe any empty-live stream.
    BotChatStreams.shared.linksChanged()
    BotChatStreams.shared.resubscribeAllEmptyLive()
  }

  // MARK: This phone's copy of the list

  private static let cacheFileName = "daex-scouts-registry.v1.json"
  /// Serializes every disk write and sign-out deletion so an in-flight save
  /// can never outlive `reset()` or overwrite a newer snapshot.
  private static let cacheQueue = DispatchQueue(label: "com.ade.scouts.registry.cache", qos: .utility)
  /// Bumped synchronously in `reset()` (and checked on `cacheQueue` before any
  /// write) so an in-flight save is dropped before touching disk.
  private static let cacheEpoch = OSAllocatedUnfairLock(initialState: UInt64(0))
  /// The file this launch opens with, by account (`preloadCache`).
  private static let launchRead = LaunchRead<[String: Any]>()

  private static var cacheURL: URL? {
    FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first?
      .appendingPathComponent(cacheFileName)
  }

  private static func isFileNotFound(_ error: Error) -> Bool {
    let nsError = error as NSError
    return nsError.domain == NSCocoaErrorDomain
      && (nsError.code == NSFileReadNoSuchFileError || nsError.code == NSFileNoSuchFileError)
  }

  /// A launch reads the file ahead of `restoreCache`, off the main thread. Makes
  /// no store and shows nothing.
  static func preloadCache(owner: String) {
    #if DEBUG
    if ADEPreviewScreen.requested != nil { return }
    #endif
    guard let url = cacheURL else { return }
    launchRead.start(owner) {
      guard let data = try? Data(contentsOf: url) else { return nil }
      return (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
    }
  }

  private static func readCache(at url: URL) -> [String: Any]? {
    let data: Data
    do {
      data = try cacheQueue.sync { try Data(contentsOf: url) }
    } catch {
      if !isFileNotFound(error) {
        CrashReporting.breadcrumb("scouts.cache", message: "cache read failed", data: [
          "domain": (error as NSError).domain,
          "code": String((error as NSError).code),
        ])
      }
      return nil
    }
    do {
      return try JSONSerialization.jsonObject(with: data) as? [String: Any]
    } catch {
      CrashReporting.breadcrumb("scouts.cache", message: "cache decode failed", data: [
        "domain": (error as NSError).domain,
        "code": String((error as NSError).code),
      ])
      return nil
    }
  }

  /// The last list this account read on this phone, so the Scouts list and a
  /// scout's page show at once while the account read runs. Another account's
  /// copy is never shown.
  private func restoreCache() {
    #if DEBUG
    if fixtureMode || ADEPreviewScreen.requested != nil { return }
    #endif
    // At a cold launch the account's session may still be restoring: the
    // phone's last signed-in owner names whose copy this is until then.
    let owner = AccountService.shared.identity?.userId
      ?? UserDefaults.standard.string(forKey: AccountService.localDataOwnerKey)
    guard rows.isEmpty, !loaded, let owner, !owner.isEmpty,
          let url = Self.cacheURL,
          let object = Self.launchRead.take(owner) ?? Self.readCache(at: url),
          object["owner"] as? String == owner,
          let raw = object["rows"] as? [[String: Any]] else { return }
    let cached: [BotRegistryRowInput] = raw.compactMap { row in
      guard let scope = row["scope"] as? String, let key = row["key"] as? String else { return nil }
      let value = row["value"]
      return BotRegistryRowInput(
        scope: scope,
        key: key,
        value: value is NSNull ? nil : value,
        updatedAt: row["updatedAt"] as? String,
        deleted: (row["deleted"] as? Bool) == true
      )
    }
    guard !cached.isEmpty else { return }
    apply(rows: cached, fromCache: true)
  }

  /// Saves the list a second after its last change, off the main thread.
  private func scheduleCacheSave() {
    #if DEBUG
    if fixtureMode || ADEPreviewScreen.requested != nil { return }
    #endif
    guard let owner = AccountService.shared.identity?.userId else { return }
    cacheSaveTask?.cancel()
    let started = generation
    let epoch = Self.cacheEpoch.withLock { $0 }
    cacheSaveTask = Task { @MainActor [weak self] in
      try? await Task.sleep(nanoseconds: 1_000_000_000)
      guard let self, !Task.isCancelled, started == self.generation, let url = Self.cacheURL else { return }
      let payload: [String: Any] = [
        "owner": owner,
        "rows": self.rows.map { row -> [String: Any] in
          var out: [String: Any] = ["scope": row.scope, "key": row.key, "value": row.value ?? NSNull()]
          if let updatedAt = row.updatedAt { out["updatedAt"] = updatedAt }
          if row.deleted { out["deleted"] = true }
          return out
        },
      ]
      guard JSONSerialization.isValidJSONObject(payload) else {
        CrashReporting.breadcrumb("scouts.cache", message: "cache payload invalid for JSON serialization")
        return
      }
      let data: Data
      do {
        data = try JSONSerialization.data(withJSONObject: payload)
      } catch {
        CrashReporting.breadcrumb("scouts.cache", message: "cache encode failed", data: [
          "domain": (error as NSError).domain,
          "code": String((error as NSError).code),
        ])
        return
      }
      Self.cacheQueue.async {
        guard Self.cacheEpoch.withLock({ $0 == epoch }) else { return }
        do {
          try FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
          try data.write(to: url, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
        } catch {
          CrashReporting.breadcrumb("scouts.cache", message: "cache write failed", data: [
            "domain": (error as NSError).domain,
            "code": String((error as NSError).code),
          ])
        }
      }
    }
  }

  private static func removeCache() {
    launchRead.drop()
    cacheEpoch.withLock { $0 &+= 1 }
    guard let url = cacheURL else { return }
    cacheQueue.async {
      do {
        try FileManager.default.removeItem(at: url)
      } catch {
        if !isFileNotFound(error) {
          CrashReporting.breadcrumb("scouts.cache", message: "cache remove failed", data: [
            "domain": (error as NSError).domain,
            "code": String((error as NSError).code),
          ])
        }
      }
    }
  }

  /// One registry write with the desktop's rules, then the rows written are
  /// shown at once (their stamp is now, so they read as the newest).
  func write(_ raw: BotRegistryWrite) async throws { try await write([raw]) }

  /// A move and its billing choice must reach the account in the same request.
  func write(_ raws: [BotRegistryWrite], expecting expected: BotSummary? = nil) async throws {
    let started = generation
    let writes = try raws.map(BotRegistry.validate)
    func readForWrite() async throws {
      await reloadAfterChange()
      guard started == generation else { throw BotRegistryClient.ClientError.signedOut }
      if let lastError { throw BotRegistryRefusal(message: lastError) }
    }
    if expected != nil || writes.contains(where: needsFreshRead) { try await readForWrite() }
    let planned: [BotRegistryRowWrite]
    do {
      // A cached key may have been removed or rejected on another device.
      // Only a change that needs a Cloud key or subscription triggers a fresh sign-in read.
      planned = try BotRegistry.planBatch(writes, rows: rows, expecting: expected, keyState: { _ in .unknown })
    } catch let refusal as BotCloudRouteRefusal where refusal.route.keyUnknown {
      await BotCloudKeys.load(again: true)
      guard started == generation else { throw BotRegistryClient.ClientError.signedOut }
      try await readForWrite()
      planned = try BotRegistry.planBatch(writes, rows: rows, expecting: expected, planOn: { BotCloudKeys.planOn($0) }, keyState: { BotCloudKeys.state($0) })
    }
    guard !planned.isEmpty else { return }
    do {
      #if DEBUG
      if !fixtureMode { try await client.write(planned) }
      #else
      try await client.write(planned)
      #endif
    } catch {
      // The relay may have committed before the connection failed.
      if started == generation { await reloadAfterChange() }
      throw error
    }
    guard started == generation else { throw BotRegistryClient.ClientError.signedOut }
    for row in planned {
      // One row per key: the list never grows with each write.
      rows.removeAll { $0.key == row.key && $0.scope == row.scope }
      rows.append(BotRegistryRowInput(scope: row.scope, key: row.key, value: row.value, updatedAt: BotRegistry.nowISO()))
    }
    registry = BotRegistry.parse(rows)
    scheduleCacheSave()
  }

  private func needsFreshRead(_ write: BotRegistryWrite) -> Bool {
    switch write.part {
    case .bot, .deleted: return true
    // The model or home another device set decides whether this one may be saved.
    case .brain: return BotRegistry.nativeProvider(modelId: (write.value as? [String: Any])?["modelId"] as? String) != nil
    case .home: return write.botId.hasPrefix("cto_") || (write.value as? [String: Any])?["kind"] as? String == "cloud"
    default: return false
    }
  }

  // MARK: Opening a scout from a link (`daex://bot/<id>`, a scout's push)

  enum OpenTarget: Equatable {
    /// The open project's Scouts tab.
    case projectTab
    /// The Hub's Scouts list (no project open).
    case hub
  }

  struct OpenRequest: Equatable {
    let id = UUID()
    let target: OpenTarget
  }

  /// A link asked for the Scouts list; the surface named by `target` shows it.
  @Published var openRequest: OpenRequest?
  /// The scout that link named, for the Scouts list to open once it shows.
  @Published private(set) var pendingScoutId: String?

  /// Without a `target` the page opens on the Scouts tab, or on the Hub's
  /// Scouts list with no project open.
  func requestOpen(botId: String?, target: OpenTarget? = nil) {
    let hasOpenProject = SyncService.shared?.activeProjectId != nil
      || SyncService.shared?.isAccountProjectScope == true
    pendingScoutId = botId.flatMap { BotRegistry.isBotId($0) ? $0 : nil }
    openRequest = OpenRequest(target: target ?? (hasOpenProject ? .projectTab : .hub))
  }

  /// The scout a link named, once: nil when it is unknown or deleted (the
  /// list shows, with no error). Reads the registry first when it isn't listed yet.
  func takePendingScout() async -> String? {
    guard let id = pendingScoutId else { return nil }
    pendingScoutId = nil
    if bot(id) == nil { await reload() }
    return bot(id) != nil ? id : nil
  }

  // MARK: Pins (`bots.pins`)

  /// The account's pins, in order (scouts that are gone already dropped).
  var pins: [String] { registry.pins }
  /// The account's groups, in order (read-only on the phone).
  var groups: [BotGroup] { registry.groups }
  /// The last pin change the account refused, as one line; cleared by the next one that lands.
  @Published private(set) var pinError: String?

  func isPinned(_ id: String) -> Bool { registry.pins.contains(id) }

  /// Pins one item (to the end of the list) or unpins it.
  func setPinned(_ id: String, _ pinned: Bool) async {
    await updatePins { ids in pinned ? ids.filter { $0 != id } + [id] : ids.filter { $0 != id } }
  }

  /// Replaces the account's pins (the whole list; last writer wins). Shown at
  /// once; a refused write puts the old pins back and says why in one line.
  /// Pinned scouts that are gone are dropped on the way; a chat's pin stays
  /// while its machine is away.
  func updatePins(_ update: ([String]) -> [String]) async {
    let started = generation
    let held = registry.pins
    let next = BotRegistry.parsePins(["v": 1, "ids": update(held).filter { !BotRegistry.isBotId($0) || bot($0) != nil }])
    guard next != held else { return }
    let heldRows = rows.filter { $0.key == BotRegistry.pinsKey }
    let row = BotRegistryRowWrite(scope: BotRegistry.scope, key: BotRegistry.pinsKey, value: ["v": 1, "ids": next])
    rows = rows.filter { $0.key != BotRegistry.pinsKey }
      + [BotRegistryRowInput(scope: row.scope, key: row.key, value: row.value, updatedAt: BotRegistry.nowISO())]
    registry = BotRegistry.parse(rows)
    do {
      #if DEBUG
      if !fixtureMode { try await client.write([row]) }
      #else
      try await client.write([row])
      #endif
      guard started == generation else { return }
      pinError = nil
    } catch {
      guard started == generation else { return }
      // Only when nothing newer replaced this list meanwhile.
      if registry.pins == next {
        rows = rows.filter { $0.key != BotRegistry.pinsKey } + heldRows
        registry = BotRegistry.parse(rows)
      }
      let adding = next.count > held.count
      pinError = "Couldn't \(adding ? "pin" : "unpin") that: \(error.localizedDescription)"
    }
  }

  /// Opening a scout marks its replies read (`bots.read.<id>`). Muting never
  /// affects this; nothing is written when nothing is new.
  func markRead(_ bot: BotSummary) async {
    guard let seq = bot.status?.lastReplySeq, seq > bot.readSeq else { return }
    try? await write(BotRegistryWrite(part: .read, botId: bot.id, value: ["seq": seq]))
  }

  /// Maximum queued first messages kept per scout while its cloud computer starts.
  static let maxHeldFirstMessagesPerBot = 20

  private static func matchesHeld(_ entry: HeldFirstMessage, botId: String, owner: String, messageId: String?) -> Bool {
    guard entry.botId == botId, entry.owner == owner else { return false }
    guard let target = nonEmptyTrimmed(messageId) else { return true }
    return entry.id == target || nonEmptyTrimmed(entry.clientSendId) == target
  }

  private func persistHeld(_ held: [HeldFirstMessage], key: String = heldKey) {
    guard heldMessageOwnerOverride == nil else { return }
    Self.writeHeld(held, key: key)
  }

  /// Holds a new cloud scout's first (or follow-up) message until its computer is up.
  /// Keeps up to `maxHeldFirstMessagesPerBot` messages in order per scout, deduplicating
  /// by `clientSendId`. Returns `false` when signed out or already at the 20-message limit.
  @discardableResult
  func holdFirstMessage(_ text: String, for botId: String, launchId: String? = nil, clientSendId: String? = nil) -> Bool {
    guard let owner = currentHeldOwner else { return false }
    let stableSendId = nonEmptyTrimmed(clientSendId) ?? UUID().uuidString.lowercased()
    var next = heldFirstMessages
    if let index = next.firstIndex(where: { Self.matchesHeld($0, botId: botId, owner: owner, messageId: stableSendId) }) {
      let existing = next[index]
      next[index] = HeldFirstMessage(
        owner: owner,
        botId: botId,
        text: text,
        heldAt: existing.heldAt,
        launchId: nonEmptyTrimmed(launchId) ?? existing.launchId,
        clientSendId: stableSendId,
        failureMessage: nil
      )
    } else {
      guard canWait(stableSendId, for: botId) else { return false }
      let inheritedLaunchId = nonEmptyTrimmed(launchId)
        ?? next.first(where: { $0.botId == botId && $0.owner == owner })?.launchId
      next.append(HeldFirstMessage(
        owner: owner,
        botId: botId,
        text: text,
        heldAt: BotRegistry.nowISO(),
        launchId: inheritedLaunchId,
        clientSendId: stableSendId,
        failureMessage: nil
      ))
    }
    heldFirstMessages = next
    persistHeld(next)
    // If this message moved from brain-sent to phone-held (e.g. retry after brain disconnect), drop the sent copy.
    let cleanedSent = sentFirstMessages.filter { !Self.matchesHeld($0, botId: botId, owner: owner, messageId: stableSendId) }
    if cleanedSent != sentFirstMessages {
      sentFirstMessages = cleanedSent
      persistHeld(cleanedSent, key: Self.sentKey)
    }
    return true
  }

  /// All held first messages for this scout, oldest first.
  func heldFirstMessages(for botId: String) -> [HeldFirstMessage] {
    guard let owner = currentHeldOwner else { return [] }
    return heldFirstMessages.filter { $0.botId == botId && $0.owner == owner }
  }

  func heldFirstMessage(for botId: String) -> HeldFirstMessage? {
    heldFirstMessages(for: botId).first
  }

  func hasHeldFirstMessage(for botId: String) -> Bool {
    !heldFirstMessages(for: botId).isEmpty
  }

  /// Removes one held/brain-sent first message (when `messageId` is set) or all
  /// of them for this scout (called after the home accepts a send, or when the
  /// user cancels or dismisses).
  func clearFirstMessage(for botId: String, messageId: String? = nil) {
    guard let owner = currentHeldOwner else { return }
    let nextHeld = heldFirstMessages.filter { !Self.matchesHeld($0, botId: botId, owner: owner, messageId: messageId) }
    if nextHeld != heldFirstMessages {
      heldFirstMessages = nextHeld
      persistHeld(nextHeld)
    }
    let nextSent = sentFirstMessages.filter { !Self.matchesHeld($0, botId: botId, owner: owner, messageId: messageId) }
    if nextSent != sentFirstMessages {
      sentFirstMessages = nextSent
      persistHeld(nextSent, key: Self.sentKey)
    }
  }

  /// Notes a first (or follow-up) message a connected brain took (display only:
  /// nothing here sends it). Keeps up to `maxHeldFirstMessagesPerBot` messages in order.
  @discardableResult
  func noteFirstMessageSent(_ text: String, for botId: String, launchId: String? = nil, clientSendId: String? = nil) -> Bool {
    guard let owner = currentHeldOwner else { return false }
    var next = sentFirstMessages.filter(Self.isFromLastDay)
    let stableSendId = nonEmptyTrimmed(clientSendId) ?? UUID().uuidString.lowercased()
    if let index = next.firstIndex(where: { Self.matchesHeld($0, botId: botId, owner: owner, messageId: stableSendId) }) {
      let existing = next[index]
      next[index] = HeldFirstMessage(
        owner: owner,
        botId: botId,
        text: text,
        heldAt: BotRegistry.nowISO(),
        launchId: nonEmptyTrimmed(launchId) ?? existing.launchId,
        clientSendId: stableSendId,
        failureMessage: nil
      )
    } else {
      guard canWait(stableSendId, for: botId) else { return false }
      let inheritedLaunchId = nonEmptyTrimmed(launchId)
        ?? next.first(where: { $0.botId == botId && $0.owner == owner })?.launchId
      next.append(HeldFirstMessage(
        owner: owner,
        botId: botId,
        text: text,
        heldAt: BotRegistry.nowISO(),
        launchId: inheritedLaunchId,
        clientSendId: stableSendId,
        failureMessage: nil
      ))
    }
    sentFirstMessages = next
    persistHeld(next, key: Self.sentKey)
    let cleanedHeld = heldFirstMessages.filter { !Self.matchesHeld($0, botId: botId, owner: owner, messageId: stableSendId) }
    if cleanedHeld != heldFirstMessages {
      heldFirstMessages = cleanedHeld
      persistHeld(cleanedHeld)
    }
    return true
  }

  /// Updates the launch id stored on every held or brain-sent first message for this scout.
  func updateFirstMessageLaunchId(_ launchId: String, for botId: String) {
    guard let owner = currentHeldOwner, let clean = nonEmptyTrimmed(launchId) else { return }
    var heldChanged = false
    for index in heldFirstMessages.indices where heldFirstMessages[index].botId == botId && heldFirstMessages[index].owner == owner {
      if heldFirstMessages[index].launchId != clean {
        heldFirstMessages[index].launchId = clean
        heldChanged = true
      }
    }
    if heldChanged { persistHeld(heldFirstMessages) }
    var sentChanged = false
    for index in sentFirstMessages.indices where sentFirstMessages[index].botId == botId && sentFirstMessages[index].owner == owner {
      if sentFirstMessages[index].launchId != clean {
        sentFirstMessages[index].launchId = clean
        sentChanged = true
      }
    }
    if sentChanged { persistHeld(sentFirstMessages, key: Self.sentKey) }
  }

  /// A new start of the scout's computer: every waiting message waits for it
  /// now, also one whose earlier start failed.
  func noteNewFirstMessageStart(launchId: String, for botId: String) {
    updateFirstMessageLaunchId(launchId, for: botId)
    noteFirstMessageFailure(nil, for: botId)
  }

  /// A message whose start failed on a brain is on no computer. This phone
  /// holds it from here, in its old place, so its next delivery takes it along.
  func holdFailedSentMessages(for botId: String) {
    guard let owner = currentHeldOwner else { return }
    let heldIds = Set(heldFirstMessages(for: botId).map(\.id))
    let failed = takeFailedSentMessages(for: botId).filter { !heldIds.contains($0.id) }
    guard !failed.isEmpty else { return }
    let mine = (failed + heldFirstMessages(for: botId)).sorted { $0.heldAt < $1.heldAt }
    heldFirstMessages = heldFirstMessages.filter { $0.botId != botId || $0.owner != owner } + mine
    persistHeld(heldFirstMessages)
  }

  /// Fewer than the limit wait for this scout, the message itself not counted.
  func canWait(_ messageId: String, for botId: String) -> Bool {
    pendingFirstMessages(for: botId).filter { $0.id != messageId }.count < Self.maxHeldFirstMessagesPerBot
  }

  /// The messages a brain did not take.
  func failedSentMessages(for botId: String) -> [HeldFirstMessage] {
    guard let owner = currentHeldOwner else { return [] }
    return sentFirstMessages.filter {
      $0.botId == botId && $0.owner == owner && $0.failureMessage != nil && Self.isFromLastDay($0)
    }
  }

  /// The messages a brain did not take, which leave the list.
  func takeFailedSentMessages(for botId: String) -> [HeldFirstMessage] {
    let failed = failedSentMessages(for: botId)
    guard !failed.isEmpty else { return [] }
    sentFirstMessages.removeAll { failed.contains($0) }
    persistHeld(sentFirstMessages, key: Self.sentKey)
    return failed
  }

  /// The scout's chat exists on its computer: what a brain took for it is in the chat now.
  private func chatExists(_ botId: String) -> Bool {
    guard let bot = bot(botId) else { return false }
    if bot.home?.isUnmadeCloud == true { return false }
    return nonEmptyTrimmed(bot.status?.sessionId) != nil || (bot.status?.lastReplySeq ?? 0) > 0
  }

  /// Taken messages leave the list with the scout's chat, so a later new
  /// computer of the same scout never shows them as waiting again.
  private func dropDeliveredSentMessages() {
    let left = sentFirstMessages.filter { $0.failureMessage != nil || !chatExists($0.botId) }
    guard left != sentFirstMessages else { return }
    sentFirstMessages = left
    persistHeld(left, key: Self.sentKey)
  }

  /// Records or clears the failure sentence on one message (when `messageId` is set)
  /// or all held/brain-sent first messages for this scout.
  func noteFirstMessageFailure(_ message: String?, for botId: String, messageId: String? = nil) {
    guard let owner = currentHeldOwner else { return }
    var heldChanged = false
    for index in heldFirstMessages.indices where Self.matchesHeld(heldFirstMessages[index], botId: botId, owner: owner, messageId: messageId) {
      if heldFirstMessages[index].failureMessage != message {
        heldFirstMessages[index].failureMessage = message
        heldChanged = true
      }
    }
    if heldChanged { persistHeld(heldFirstMessages) }
    var sentChanged = false
    for index in sentFirstMessages.indices where Self.matchesHeld(sentFirstMessages[index], botId: botId, owner: owner, messageId: messageId) {
      if sentFirstMessages[index].failureMessage != message {
        sentFirstMessages[index].failureMessage = message
        sentChanged = true
      }
    }
    if sentChanged { persistHeld(sentFirstMessages, key: Self.sentKey) }
  }

  /// All pending first messages for a new or relaunching cloud scout, oldest first:
  /// held on this phone, or taken by a connected brain (until the scout's chat exists).
  func pendingFirstMessages(for botId: String) -> [HeldFirstMessage] {
    guard let owner = currentHeldOwner else { return [] }
    let held = heldFirstMessages.filter { $0.botId == botId && $0.owner == owner }
    let sent: [HeldFirstMessage]
    if chatExists(botId) {
      sent = []
    } else {
      sent = sentFirstMessages.filter { $0.botId == botId && $0.owner == owner && Self.isFromLastDay($0) }
    }
    if sent.isEmpty { return held }
    if held.isEmpty { return sent }
    let heldIds = Set(held.map(\.id))
    let combined = held + sent.filter { !heldIds.contains($0.id) }
    return combined.sorted { $0.heldAt < $1.heldAt }
  }

  /// Nil when no first message waits. True when none is on its way: all
  /// failed, or the oldest one this phone holds did (it sends them in order).
  func firstMessagesStopped(for botId: String) -> Bool? {
    let pending = pendingFirstMessages(for: botId)
    guard !pending.isEmpty else { return nil }
    return heldFirstMessage(for: botId)?.failureMessage != nil || pending.allSatisfy { $0.failureMessage != nil }
  }

  private static func isFromLastDay(_ entry: HeldFirstMessage) -> Bool {
    heldDate(entry.heldAt).map { $0 > Date().addingTimeInterval(-24 * 60 * 60) } ?? false
  }

  /// `BotRegistry.nowISO()` writes fractional seconds.
  private static func heldDate(_ text: String) -> Date? {
    BotRegistry.parseISODate(text)
  }

  private static let heldKey = "daex.bots.heldFirstMessages.v1"
  private static let sentKey = "daex.bots.sentFirstMessages.v1"

  private static func readHeld(key: String = heldKey) -> [HeldFirstMessage] {
    guard let data = UserDefaults.standard.data(forKey: key),
          let held = try? JSONDecoder().decode([HeldFirstMessage].self, from: data) else { return [] }
    return held
  }

  private static func writeHeld(_ held: [HeldFirstMessage], key: String = heldKey) {
    #if DEBUG
    // The preview screens never touch this phone's saved state.
    if ADEPreviewScreen.requested != nil { return }
    #endif
    if held.isEmpty {
      UserDefaults.standard.removeObject(forKey: key)
    } else if let data = try? JSONEncoder().encode(held) {
      UserDefaults.standard.set(data, forKey: key)
    }
  }

  #if DEBUG
  /// Fixtures for the preview screens only.
  /// Preview screens only: reads and writes stay on this phone.
  private var fixtureMode = false
  var inFixtureMode: Bool { fixtureMode }
  /// The preview screens' home states by scout id (no machine connects there).
  private(set) var fixtureHomeViews: [String: BotHomeView] = [:]

  func loadFixtureRows(_ fixture: [BotRegistryRowInput], homes: [String: BotHomeView] = [:]) {
    fixtureMode = true
    fixtureHomeViews = homes
    apply(rows: fixture)
    loaded = true
  }
  #endif
}

// MARK: - A scout's chat stream

/// One live link to a machine, as a scout's chat stream needs it. A new
/// socket is a new `generation`: what was subscribed on the old one is gone.
struct BotChatLink: Equatable, Hashable {
  let machineKey: String
  let generation: UInt64
  let chatStreaming: Bool
  let chatLogV2: Bool
}

extension SyncService {
  /// The live link to `machineKey` (the workspace owner's, or another
  /// machine's roster link); nil while it is not live.
  func botChatLink(machineKey: String) -> BotChatLink? {
    if machineKey == workspaceMachineKey { return workspaceBotChatLink }
    return machineFleet?.connection(for: machineKey)?.botChatLink
  }

  /// Sends one chat envelope on `link`, only while that same socket is up.
  func sendBotChatEnvelope(_ type: String, payload: [String: Any], link: BotChatLink) -> Bool {
    guard botChatLink(machineKey: link.machineKey) == link else { return false }
    if link.machineKey == workspaceMachineKey {
      return sendWorkspaceBotChatEnvelope(type: type, payload: payload)
    }
    return machineFleet?.connection(for: link.machineKey)?.send(type: type, requestId: nil, payload: payload) ?? false
  }
}

/// A scout's chat lives in its home's scouts scope, not in a project. While it
/// is on screen it follows the home's live stream: `chat_subscribe` with
/// `chatScope: "bot"` on the scout's home, resumed from the thread's last
/// sequence after a reconnect. A home whose DAEX does not serve that scope
/// (it answers `unavailable`, never answers, or answers an empty snapshot for
/// a chat that has rows) is read the old way instead: the history once, then
/// `chat.streamEvents` through `bots.call` while the app is in front. One way
/// at a time per chat, so no row arrives twice. Nothing runs for a closed chat.
@MainActor
final class BotChatStreams {
  /// One line for each change of mode, so a chat that stopped says where.
  private static let log = Logger(subsystem: "com.ade.ios", category: "scout-chat")

  static let shared = BotChatStreams()

  enum Mode: Equatable {
    /// The home is not live (a resting cloud scout shows its saved copy).
    case waiting
    /// `chat_subscribe` went out on this link; its answer decides.
    case subscribing(BotChatLink)
    /// The home streams the chat on this link.
    case live(BotChatLink)
    /// Read through `bots.call` on this link.
    case polling(BotChatLink)
  }

  private struct Stream {
    let botId: String
    var mode: Mode = .waiting
    /// The wait for the home, the polling loop or the subscribe watchdog.
    var task: Task<Void, Never>?
    var cursor = 0
    var stalled = false
    /// Polling's history read is in; a resumed poll only drains what is new.
    var historyDone = false
    /// Stopped because the app left the front; it starts again when it is back.
    var paused = false
    /// The transport `seq` of the last live row (older hosts' resume point).
    var legacySeq: Int?
    /// The link whose answer showed it does not serve the scouts scope.
    var scopeUnsupportedOn: BotChatLink?
    /// The last subscribe answered an empty snapshot: the home had nothing
    /// to follow yet. Polling subscribes again once it sees a row; an empty
    /// answer then means the home does not serve the scope.
    var resubscribeOnActivity = false
    /// Entered `.live` from an empty snapshot for a 0-reply scout without yet
    /// seeing a live `chat_event`. If the host had not resolved the scout as
    /// local during that subscribe, it installed no watcher — so once
    /// `ensureSession`, a `bots_event` status update, or a registry reload
    /// arrives, we re-subscribe on the open socket.
    var acceptedEmptyLive = false
  }

  private struct LiveDrainKey: Hashable {
    let sessionId: String
    let link: BotChatLink
  }

  private var streams: [String: Stream] = [:]
  private weak var sync: SyncService?
  private var activeObserver: NSObjectProtocol?
  /// Gives slow relay/cellular 256 KB snapshots room to land before falling back
  /// to temporary polling; a single timeout no longer marks the host unsupported.
  private static let subscribeAnswerWaitNanoseconds: UInt64 = 6_000_000_000
  /// The safety net while a chat waits for its home: a new or returning link
  /// wakes it at once (`linksChanged`), so this only covers a missed signal.
  private static let homeWaitSafetyNanoseconds: UInt64 = 15_000_000_000
  /// Live rows that arrived while earlier ones were still being decoded,
  /// scoped per `(sessionId, link)` so a stale drain never clears a
  /// replacement link's queued events.
  private var pendingLive: [LiveDrainKey: [[String: Any]]] = [:]
  private var drainingLive: Set<LiveDrainKey> = []

  init() {
    // A chat still on screen when the app comes back picks up where it stopped.
    activeObserver = NotificationCenter.default.addObserver(
      forName: UIApplication.didBecomeActiveNotification, object: nil, queue: .main
    ) { [weak self] _ in
      MainActor.assumeIsolated { self?.resumePaused() }
    }
  }

  func isOpen(_ sessionId: String) -> Bool { streams[sessionId] != nil }
  func isStalled(_ sessionId: String) -> Bool { streams[sessionId]?.stalled == true }
  func mode(_ sessionId: String) -> Mode? { streams[sessionId]?.mode }

  func open(sessionId: String, botId: String, sync: SyncService, requestSnapshot: Bool) {
    self.sync = sync
    guard var stream = streams[sessionId] else {
      streams[sessionId] = Stream(botId: botId)
      advance(sessionId)
      return
    }
    guard requestSnapshot else {
      advance(sessionId)
      return
    }
    // A fresh snapshot (Retry, or the screen asked for one).
    stream.stalled = false
    stream.paused = false
    switch stream.mode {
    case .live(let link), .subscribing(let link):
      streams[sessionId] = stream
      subscribe(sessionId, link: link, requestSnapshot: true)
    case .polling(let link):
      stream.historyDone = false
      streams[sessionId] = stream
      startPolling(sessionId, link: link)
    case .waiting:
      streams[sessionId] = stream
      advance(sessionId)
    }
  }

  func close(sessionId: String) {
    pendingLive = pendingLive.filter { $0.key.sessionId != sessionId }
    guard let stream = streams.removeValue(forKey: sessionId) else { return }
    stream.task?.cancel()
    switch stream.mode {
    case .live(let link), .subscribing(let link):
      sendUnsubscribe(sessionId, botId: stream.botId, link: link)
    case .polling, .waiting:
      break
    }
  }

  /// A link went live or came back (`restoreChatSubscriptions`): every open
  /// scout chat checks its home again and subscribes on the new socket.
  func linksChanged() {
    for sessionId in streams.keys.sorted() { advance(sessionId) }
  }

  /// Re-subscribes any open stream for `botId` that accepted an empty snapshot
  /// as live before receiving any live event (handles a scout whose home had
  /// not resolved it as local at initial subscribe time).
  func resubscribeIfEmptyLive(botId: String) {
    for sessionId in streams.keys.sorted() {
      guard let stream = streams[sessionId],
            stream.botId == botId,
            stream.acceptedEmptyLive,
            case .live(let link) = stream.mode,
            homeLink(botId) == link else { continue }
      streams[sessionId]?.acceptedEmptyLive = false
      subscribe(sessionId, link: link, requestSnapshot: false)
    }
  }

  func resubscribeAllEmptyLive() {
    for sessionId in streams.keys.sorted() {
      guard let stream = streams[sessionId], stream.acceptedEmptyLive else { continue }
      resubscribeIfEmptyLive(botId: stream.botId)
    }
  }

  private func bot(_ botId: String) -> BotSummary? { BotsStore.shared.bot(botId) }

  /// The live link to the scout's home, or nil. Reads only this phone's
  /// connection state: reading never wakes a computer.
  private func homeLink(_ botId: String) -> BotChatLink? {
    guard let sync, let bot = bot(botId) else { return nil }
    let view = sync.botHomeView(bot)
    guard view.live, let fleetKey = view.fleetKey else { return nil }
    return sync.botChatLink(machineKey: fleetKey)
  }

  /// Puts the chat in the right mode for its home's current link.
  private func advance(_ sessionId: String) {
    guard var stream = streams[sessionId] else { return }
    guard let link = homeLink(stream.botId) else {
      if case .waiting = stream.mode, stream.task != nil || stream.paused { return }
      stream.task?.cancel()
      stream.mode = .waiting
      stream.task = Task { @MainActor [weak self] in await self?.waitForHome(sessionId) }
      streams[sessionId] = stream
      return
    }
    switch stream.mode {
    case .live(let current) where current == link:
      return
    case .subscribing(let current) where current == link:
      return
    case .polling(let current) where current == link:
      if stream.task != nil || stream.paused { return }
      startPolling(sessionId, link: link)
      return
    default:
      break
    }
    if link.chatStreaming, stream.scopeUnsupportedOn != link {
      subscribe(sessionId, link: link, requestSnapshot: false)
    } else {
      startPolling(sessionId, link: link)
    }
  }

  /// Until the home is live, only this phone's own state is checked (a
  /// resting cloud scout shows its saved copy from the account meanwhile).
  private func waitForHome(_ sessionId: String) async {
    while !Task.isCancelled, streams[sessionId] != nil {
      if pauseIfInBackground(sessionId) { return }
      if let botId = streams[sessionId]?.botId, homeLink(botId) != nil {
        streams[sessionId]?.task = nil
        advance(sessionId)
        return
      }
      try? await Task.sleep(nanoseconds: Self.homeWaitSafetyNanoseconds)
    }
  }

  private func resumePaused() {
    for (sessionId, stream) in streams where stream.paused && stream.task == nil {
      streams[sessionId]?.paused = false
      advance(sessionId)
    }
  }

  /// In the background nothing polls: the loop ends and waits for the app to come back.
  private func pauseIfInBackground(_ sessionId: String) -> Bool {
    guard UIApplication.shared.applicationState != .active else { return false }
    streams[sessionId]?.task = nil
    streams[sessionId]?.paused = true
    return true
  }

  // MARK: The live stream

  private func subscribe(_ sessionId: String, link: BotChatLink, requestSnapshot: Bool) {
    guard var stream = streams[sessionId], let sync else { return }
    stream.task?.cancel()
    stream.task = nil
    var payload: [String: Any] = [
      "chatScope": "bot",
      "botId": stream.botId,
      "sessionId": sessionId,
      "maxBytes": syncChatSubscriptionMaxBytes,
    ]
    let resumePoint = sync.chatThreadKey(for: sessionId).flatMap { sync.chatThreadRegistry.resumePoint(for: $0) }
    for (field, value) in chatThreadSubscribeResumeFields(
      hostSupportsChatLogV2: link.chatLogV2,
      includeResume: !requestSnapshot,
      resumePoint: resumePoint,
      legacySinceSeq: stream.legacySeq
    ) {
      payload[field] = value
    }
    guard sync.sendBotChatEnvelope("chat_subscribe", payload: payload, link: link) else {
      // The socket just went: the next link (`linksChanged`) takes it from
      // here; the wait is only the safety net.
      stream.mode = .waiting
      stream.task = Task { @MainActor [weak self] in
        try? await Task.sleep(nanoseconds: Self.homeWaitSafetyNanoseconds)
        await self?.waitForHome(sessionId)
      }
      streams[sessionId] = stream
      return
    }
    stream.mode = .subscribing(link)
    Self.log.info("subscribe sent chat=\(sessionId, privacy: .public) generation=\(link.generation, privacy: .public)")
    // On a first timeout, fall back to temporary polling rather than
    // permanently marking a slow relay host unsupported; a late snapshot still
    // upgrades straight to live, and only a second timeout marks unsupported.
    stream.task = Task { @MainActor [weak self] in
      try? await Task.sleep(nanoseconds: Self.subscribeAnswerWaitNanoseconds)
      guard let self, !Task.isCancelled,
            var current = self.streams[sessionId],
            current.mode == .subscribing(link) else { return }
      current.task = nil
      Self.log.notice("subscribe unanswered chat=\(sessionId, privacy: .public) again=\(current.resubscribeOnActivity, privacy: .public)")
      if current.resubscribeOnActivity {
        self.streams[sessionId] = current
        self.markScopeUnsupported(sessionId, link: link)
      } else {
        current.resubscribeOnActivity = true
        self.streams[sessionId] = current
        self.startPolling(sessionId, link: link)
      }
    }
    streams[sessionId] = stream
  }

  private func sendUnsubscribe(_ sessionId: String, botId: String, link: BotChatLink) {
    _ = sync?.sendBotChatEnvelope("chat_unsubscribe", payload: [
      "chatScope": "bot",
      "botId": botId,
      "sessionId": sessionId,
    ], link: link)
  }

  private func markScopeUnsupported(_ sessionId: String, link: BotChatLink) {
    guard var stream = streams[sessionId] else { return }
    stream.scopeUnsupportedOn = link
    stream.resubscribeOnActivity = false
    streams[sessionId] = stream
    startPolling(sessionId, link: link)
  }

  /// True when this frame is for an open scout chat on `machineKey`; the
  /// connection then hands it to `receive` and nothing else applies it.
  func claims(_ payload: Any, machineKey: String?) -> Bool {
    guard let sessionId = (payload as? [String: Any])?["sessionId"] as? String else { return false }
    return claims(sessionId: sessionId, machineKey: machineKey)
  }

  /// Session-id overload for single-pass decoded hot frames (avoids
  /// materializing a `[String: Any]` dictionary for non-scout chats).
  func claims(sessionId: String?, machineKey: String?) -> Bool {
    guard let machineKey,
          let sessionId,
          let stream = streams[sessionId] else { return false }
    switch stream.mode {
    case .live(let link), .subscribing(let link), .polling(let link):
      return link.machineKey == machineKey
    case .waiting:
      return sync?.botChatId(for: sessionId) != nil
    }
  }

  /// A `chat_subscribe` answer or a `chat_event` for a claimed scout chat,
  /// from the socket of `generation` on `machineKey`.
  func receive(type: String, payload: Any, machineKey: String, generation: UInt64) async {
    guard let dict = payload as? [String: Any], let sessionId = dict["sessionId"] as? String,
          let stream = streams[sessionId] else { return }
    switch (type, stream.mode) {
    case ("chat_subscribe", .subscribing(let link)) where link.machineKey == machineKey && link.generation == generation:
      await receiveSnapshot(dict, sessionId: sessionId, link: link)
    case ("chat_subscribe", .polling(let link)) where link.machineKey == machineKey && link.generation == generation && stream.resubscribeOnActivity:
      // A slow snapshot that arrived after the subscribe wait timed out into
      // temporary polling: upgrade straight back to live streaming.
      await receiveSnapshot(dict, sessionId: sessionId, link: link)
    case ("chat_subscribe", .live(let link)) where link.machineKey == machineKey && link.generation == generation:
      // The answer to a second subscribe (the first one's answer made it live).
      // The home streams on from this snapshot, so rows between the two are
      // only here. An empty or refused one changes nothing.
      guard dict["unavailable"] == nil, (dict["events"] as? [Any])?.isEmpty == false else { return }
      await receiveSnapshot(dict, sessionId: sessionId, link: link)
    case ("chat_event", .live(let link)) where link.machineKey == machineKey && link.generation == generation:
      await receiveEvent(dict, sessionId: sessionId, link: link)
    default:
      // An answer to a subscribe this chat no longer waits on, a row while it
      // polls, or a row from an old socket: never applied twice.
      break
    }
  }

  private func receiveSnapshot(_ dict: [String: Any], sessionId: String, link: BotChatLink) async {
    guard let sync else { return }
    if dict["unavailable"] is [String: Any] {
      Self.log.notice("subscribe refused chat=\(sessionId, privacy: .public)")
      markScopeUnsupported(sessionId, link: link)
      return
    }
    let decoded = await Task.detached(priority: .userInitiated) {
      chatThreadDecodeSnapshot(dict, hostSupportsChatLogV2: link.chatLogV2)
    }.value
    guard var stream = streams[sessionId],
          stream.mode == .subscribing(link)
            || stream.mode == .live(link)
            || (stream.mode == .polling(link) && stream.resubscribeOnActivity) else { return }
    stream.task?.cancel()
    stream.task = nil
    guard let decoded else {
      streams[sessionId] = stream
      markScopeUnsupported(sessionId, link: link)
      return
    }
    let emptyAnswer = decoded.events.isEmpty && decoded.pinnedEvents.isEmpty
    Self.log.info("snapshot chat=\(sessionId, privacy: .public) rows=\(decoded.events.count, privacy: .public) resumed=\(decoded.resumed, privacy: .public)")
    // A resume with nothing new, or a scout that has not replied yet: the home
    // follows the chat (it keeps a subscription on a transcript that is not
    // written yet), so it streams from here with no polling — and still routes
    // the empty snapshot so ChatThreadEngine clears its loading skeleton.
    let expectsNoRows = (bot(stream.botId)?.status?.lastReplySeq ?? 0) == 0
    if emptyAnswer && !decoded.resumed && !expectsNoRows {
      // A chat that has replies answered empty: an older home that did not
      // serve the scope. Never applied: an empty snapshot would blank a chat
      // that has rows.
      if stream.resubscribeOnActivity {
        streams[sessionId] = stream
        markScopeUnsupported(sessionId, link: link)
        return
      }
      stream.resubscribeOnActivity = true
      streams[sessionId] = stream
      startPolling(sessionId, link: link)
      return
    }
    stream.mode = .live(link)
    stream.stalled = false
    stream.resubscribeOnActivity = false
    stream.acceptedEmptyLive = emptyAnswer && !decoded.resumed && expectsNoRows
    if !decoded.resumed || decoded.resumeKind == "sequence" { stream.legacySeq = nil }
    streams[sessionId] = stream
    if let key = sync.chatThreadKey(for: sessionId) {
      sync.chatThreadRegistry.routeSnapshot(decoded, key: key)
    }
  }

  private func receiveEvent(_ dict: [String: Any], sessionId: String, link: BotChatLink) async {
    let seq = (dict["seq"] as? NSNumber)?.intValue
    if let seq, let last = streams[sessionId]?.legacySeq, seq <= last { return }
    streams[sessionId]?.acceptedEmptyLive = false
    let drainKey = LiveDrainKey(sessionId: sessionId, link: link)
    pendingLive[drainKey, default: []].append(dict)
    // One drain per (chat, link), in arrival order; rows that land meanwhile
    // join the next batch instead of each taking its own hop, and a stale drain
    // can never clear a replacement link's queued events.
    guard drainingLive.insert(drainKey).inserted else { return }
    defer { drainingLive.remove(drainKey) }
    while let batch = pendingLive.removeValue(forKey: drainKey), !batch.isEmpty {
      let decoded = await Task.detached(priority: .userInitiated) {
        batch.map { chatThreadDecodeLiveEvent($0) }
      }.value
      guard let sync, streams[sessionId]?.mode == .live(link),
            let key = sync.chatThreadKey(for: sessionId) else {
        pendingLive.removeValue(forKey: drainKey)
        return
      }
      for (raw, event) in zip(batch, decoded) {
        guard let event else { continue }
        let rowSeq = (raw["seq"] as? NSNumber)?.intValue
        if let rowSeq, let last = streams[sessionId]?.legacySeq, rowSeq <= last { continue }
        if let rowSeq { streams[sessionId]?.legacySeq = rowSeq }
        sync.chatThreadRegistry.routeLive(event, key: key)
        sync.applyChatSessionMetaModeUpdateIfNeeded(envelope: event.envelope, rawPayload: raw)
      }
    }
  }

  // MARK: The fallback: `bots.call`

  private func startPolling(_ sessionId: String, link: BotChatLink) {
    guard var stream = streams[sessionId] else { return }
    stream.task?.cancel()
    stream.mode = .polling(link)
    Self.log.notice("reads by poll chat=\(sessionId, privacy: .public) generation=\(link.generation, privacy: .public)")
    stream.paused = false
    stream.task = Task { @MainActor [weak self] in await self?.poll(sessionId, link: link) }
    streams[sessionId] = stream
  }

  private func poll(_ sessionId: String, link: BotChatLink) async {
    guard let sync, let botId = streams[sessionId]?.botId else { return }
    // Still the chat's way on this link: a newer socket or mode takes over.
    func current() -> BotSummary? {
      guard !Task.isCancelled, streams[sessionId]?.mode == .polling(link) else { return nil }
      return bot(botId)
    }
    if pauseIfInBackground(sessionId) { return }
    // The history first, as a snapshot of the thread.
    if streams[sessionId]?.historyDone != true {
      guard let bot = current() else { return }
      do {
        let raw = try await sync.botsCall(bot, method: "chat.getEventHistory", args: ["maxBytes": syncChatSubscriptionMaxBytes])
        var dict = (raw as? [String: Any]) ?? [:]
        if dict["sessionId"] == nil { dict["sessionId"] = sessionId }
        if dict["events"] == nil, let events = raw as? [Any] { dict["events"] = events }
        let decoded = await Task.detached(priority: .userInitiated) {
          chatThreadDecodeSnapshot(dict, hostSupportsChatLogV2: false)
        }.value
        guard current() != nil else { return }
        if let decoded, let key = sync.chatThreadKey(for: sessionId) {
          sync.chatThreadRegistry.routeSnapshot(decoded, key: key)
        }
      } catch {
        guard current() != nil else { return }
        streams[sessionId]?.stalled = true
        streams[sessionId]?.task = nil
        if let key = sync.chatThreadKey(for: sessionId) {
          sync.chatThreadRegistry.markSnapshotStalled(key, message: error.localizedDescription)
        }
        return
      }
      streams[sessionId]?.historyDone = true
      streams[sessionId]?.stalled = false
    }
    // Then what happens next, while the chat is open and the app is in front.
    var idleRounds = 0
    while current() != nil {
      if pauseIfInBackground(sessionId) { return }
      if homeLink(botId) != link {
        // The home's socket changed or went: subscribe again there, or wait.
        streams[sessionId]?.task = nil
        advance(sessionId)
        return
      }
      guard let bot = current() else { return }
      let cursor = streams[sessionId]?.cursor ?? 0
      if let raw = try? await sync.botsCall(bot, method: "chat.streamEvents", args: ["cursor": cursor, "limit": 200]) as? [String: Any] {
        guard current() != nil else { return }
        let events = (raw["events"] as? [[String: Any]]) ?? []
        if let next = (raw["nextCursor"] as? NSNumber)?.intValue { streams[sessionId]?.cursor = next }
        let payloads = events.compactMap { $0["payload"] as? [String: Any] }
        if !payloads.isEmpty {
          // The whole page in one hop off the main thread.
          let decoded = await Task.detached(priority: .userInitiated) {
            payloads.compactMap { chatThreadDecodeLiveEvent($0) }
          }.value
          guard current() != nil else { return }
          if let key = sync.chatThreadKey(for: sessionId) {
            for live in decoded { sync.chatThreadRegistry.routeLive(live, key: key) }
          }
        }
        // The home had nothing to follow when it was asked; it has now. The
        // snapshot it answers replaces what polling showed, so no row doubles.
        if !events.isEmpty, streams[sessionId]?.resubscribeOnActivity == true,
           link.chatStreaming, streams[sessionId]?.scopeUnsupportedOn != link {
          streams[sessionId]?.task = nil
          subscribe(sessionId, link: link, requestSnapshot: false)
          return
        }
        idleRounds = events.isEmpty ? idleRounds + 1 : 0
        if (raw["hasMore"] as? Bool) == true { continue }
      }
      // Quick while things happen, slower once the chat is quiet.
      let wait: UInt64 = idleRounds < 5 ? 1_500_000_000 : 4_000_000_000
      try? await Task.sleep(nanoseconds: wait)
    }
  }

  /// One older page of a scout's chat.
  func fetchOlderPage(sessionId: String, request: ChatThreadOlderRequest, sync: SyncService) async throws -> ChatThreadOlderPageInput {
    guard let botId = streams[sessionId]?.botId ?? sync.botChatId(for: sessionId), let bot = bot(botId) else {
      throw NSError(domain: "ADE", code: 27, userInfo: [NSLocalizedDescriptionKey: "Open the chat to load earlier messages."])
    }
    var args: [String: Any] = ["maxBytes": syncChatHistoryTailPageMaxBytes]
    switch request {
    case .beforeSequence(let sequence): args["beforeSequence"] = sequence
    case .beforeOffset(let offset): args["beforeOffset"] = max(0, offset)
    }
    let raw = try await sync.botsCall(bot, method: "chat.getEventHistoryPage", args: args)
    let decoded = await Task.detached(priority: .userInitiated) {
      chatThreadDecodeOlderPage(raw, requestedSessionId: sessionId)
    }.value
    guard let decoded else {
      throw NSError(domain: "ADE", code: 28, userInfo: [NSLocalizedDescriptionKey: "Could not read earlier chat messages."])
    }
    return decoded
  }
}

/// `bots.call:<botId>:<method>`: the action name a scout's chat uses inside
/// the chat pipeline (`SyncService.chatActionName`), rewritten into one
/// `bots.call` at `sendCommand`.
let botsCallPseudoActionPrefix = "bots.call:"

/// The real action behind a scout chat's pseudo action, for capability checks.
func botsCallBaseAction(_ action: String) -> String {
  action.hasPrefix(botsCallPseudoActionPrefix) ? "bots.call" : action
}

/// `bots.call:<botId>:<method>` → (botId, method), else nil.
func botsCallParsePseudoAction(_ action: String) -> (botId: String, method: String)? {
  guard action.hasPrefix(botsCallPseudoActionPrefix) else { return nil }
  let rest = action.dropFirst(botsCallPseudoActionPrefix.count)
  guard let colon = rest.firstIndex(of: ":") else { return nil }
  let botId = String(rest[..<colon])
  let method = String(rest[rest.index(after: colon)...])
  guard BotRegistry.isBotId(botId), !method.isEmpty else { return nil }
  return (botId, method)
}

/// A chat action name as a scout's chat method (`chat.getTranscript` stays,
/// the history reads use the brain's shorter names).
func botsChatMethod(for projectAction: String) -> String {
  switch projectAction {
  case "chat.getChatEventHistory": return "chat.getEventHistory"
  case "chat.getChatEventHistoryPage": return "chat.getEventHistoryPage"
  default: return projectAction
  }
}

// MARK: - A scout's screen

/// A scout's own screen, as `bots.call` `computerView` names it (desktop
/// `BotComputerScreen`). What is open, never a live picture.
struct BotComputerScreen: Decodable, Equatable {
  struct Window: Decodable, Equatable, Identifiable {
    var id: Int
    var title: String?
    var appName: String
    var minimized: Bool

    private enum CodingKeys: String, CodingKey { case id, title, appName, minimized }

    init(id: Int, title: String?, appName: String, minimized: Bool) {
      self.id = id
      self.title = title
      self.appName = appName
      self.minimized = minimized
    }

    init(from decoder: Decoder) throws {
      let c = try decoder.container(keyedBy: CodingKeys.self)
      id = try c.decode(Int.self, forKey: .id)
      title = try? c.decodeIfPresent(String.self, forKey: .title)
      appName = (try? c.decode(String.self, forKey: .appName)) ?? "Window"
      minimized = (try? c.decode(Bool.self, forKey: .minimized)) ?? false
    }

    /// What a row says: the window's title, else its app.
    var shownTitle: String { nonEmptyTrimmed(title) ?? appName }
  }

  /// The `laneId` every stream action of this screen takes.
  var ownerId: String
  /// `bot`: the scout's own screen. `lane`: a project CTO's lane screen.
  var ownerKind: String
  var projectId: String
  /// "Linux Desktop", "Mac Desktop" or "Windows Desktop".
  var product: String
  /// Which screen it is (`windows-shared`: the PC's main desktop); nil from an older home.
  var seat: String? = nil
  var width: Int
  var height: Int
  var windows: [Window]
  /// Someone is watching it now.
  var streaming: Bool
  var recording: Bool

  private enum CodingKeys: String, CodingKey { case ownerId, ownerKind, projectId, product, seat, width, height, windows, streaming, recording }

  init(ownerId: String, ownerKind: String, projectId: String, product: String, width: Int, height: Int, windows: [Window], streaming: Bool, recording: Bool) {
    self.ownerId = ownerId
    self.ownerKind = ownerKind
    self.projectId = projectId
    self.product = product
    self.width = width
    self.height = height
    self.windows = windows
    self.streaming = streaming
    self.recording = recording
  }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    ownerId = try c.decode(String.self, forKey: .ownerId)
    ownerKind = (try? c.decode(String.self, forKey: .ownerKind)) ?? "bot"
    projectId = (try? c.decode(String.self, forKey: .projectId)) ?? ""
    product = (try? c.decode(String.self, forKey: .product)) ?? "Desktop"
    seat = try? c.decodeIfPresent(String.self, forKey: .seat)
    width = (try? c.decode(Int.self, forKey: .width)) ?? 0
    height = (try? c.decode(Int.self, forKey: .height)) ?? 0
    windows = (try? c.decode([Window].self, forKey: .windows)) ?? []
    streaming = (try? c.decode(Bool.self, forKey: .streaming)) ?? false
    recording = (try? c.decode(Bool.self, forKey: .recording)) ?? false
  }
}

extension SyncService {
  /// The machine a scout's screen is watched from: its home's live link.
  /// Nil while the home is not live (a resting cloud scout is never woken
  /// to watch it).
  func botScreenMachineKey(_ bot: BotSummary) -> String? {
    let view = botHomeView(bot)
    guard view.live, let fleetKey = view.fleetKey else { return nil }
    return fleetKey
  }

  /// Whether the home serves `bots.screen*` (an older home does not; the
  /// Computer screen then lists the windows without Watch).
  func supportsBotScreen(machineKey: String) -> Bool {
    if machineKey == workspaceMachineKey {
      return canAskForLiveRequests() && supportsRemoteAction("bots.screenSubscribe")
    }
    guard let connection = machineFleet?.connection(for: machineKey), connection.presentedLink.showsLive else { return false }
    return connection.supportsAction("bots.screenSubscribe")
  }

  /// Starts streaming the scout's screen to this socket. Never starts a
  /// screen: a home with none open answers a sentence.
  func botScreenSubscribe(botId: String, machineKey: String, subscriptionId: String, viewerLabel: String?) async throws -> MacDesktopStreamSubscribeResult {
    guard supportsBotScreen(machineKey: machineKey) else {
      throw BotRegistryRefusal(message: "Watching a \(Brand.botNoun)'s screen needs a newer \(Brand.name) on its computer.")
    }
    var args: [String: Any] = ["botId": botId, "subscriptionId": subscriptionId]
    if let viewerLabel = nonEmptyTrimmed(viewerLabel) { args["viewerLabel"] = viewerLabel }
    return try decode(try await sendBotScreenCommand("bots.screenSubscribe", args: args, machineKey: machineKey), as: MacDesktopStreamSubscribeResult.self)
  }

  /// Ends this viewer's stream. Best effort: a closed socket already ended it.
  func botScreenUnsubscribe(machineKey: String, subscriptionId: String) async {
    guard machineKey == workspaceMachineKey ? canSendLiveRequests() : machineFleet?.hasLink(machineKey) == true,
          supportsBotScreen(machineKey: machineKey) else { return }
    _ = try? await sendBotScreenCommand("bots.screenUnsubscribe", args: ["subscriptionId": subscriptionId], machineKey: machineKey)
  }

  /// Stops the scout's screen on its home (windows close).
  func botScreenStop(botId: String, machineKey: String) async throws {
    guard supportsBotScreen(machineKey: machineKey) else {
      throw BotRegistryRefusal(message: "Stopping a \(Brand.botNoun)'s screen needs a newer \(Brand.name) on its computer.")
    }
    _ = try await sendBotScreenCommand("bots.screenStop", args: ["botId": botId], machineKey: machineKey)
  }

  /// Runtime-scoped (no project) on the home's own socket.
  // MARK: Make this a scout (`bots.adoptChat`)

  /// Whether the plain chat's machine (`machineKey`, nil for the workspace owner)
  /// can make it a scout now: connected, and new enough to have the command.
  func supportsBotAdopt(machineKey: String?) -> Bool {
    guard let key = machineKey ?? workspaceMachineKey else { return false }
    if key == workspaceMachineKey {
      return canAskForLiveRequests() && supportsRemoteAction("bots.adoptChat")
    }
    guard let connection = machineFleet?.connection(for: key), connection.presentedLink.showsLive else { return false }
    return connection.supportsAction("bots.adoptChat")
  }

  /// Whether the chat's machine is connected at all (a connected one without
  /// the command needs an update).
  func botAdoptMachineLive(machineKey: String?) -> Bool {
    guard let key = machineKey ?? workspaceMachineKey else { return false }
    if key == workspaceMachineKey { return canAskForLiveRequests() }
    return machineFleet?.isLive(key) == true
  }

  /// Makes a plain chat a scout on the chat's own machine (runtime scope, no
  /// project): its history comes along to the scout's new chat, and the plain
  /// chat goes to Recently deleted. Throws the machine's refusal as it is
  /// (a turn running, a project chat, a cloud computer, the account full, a
  /// model a scout can't run on, an older build).
  /// `place`: where the chat was when the person asked. Nothing is sent when it is not there now.
  func botAdoptChat(
    sessionId: String, name: String, look: BotLook, machineKey: String?, at place: SyncPlace? = nil
  ) async throws -> (botId: String, sessionId: String) {
    if let place { _ = try commandTarget(ofSession: sessionId, at: place) }
    guard let key = place?.machineKey ?? machineKey ?? workspaceMachineKey else {
      throw BotRegistryRefusal(message: "That chat's computer isn't connected.")
    }
    let raw = try await sendCommand(
      action: "bots.adoptChat",
      args: ["sessionId": sessionId, "name": name, "look": look.record],
      disconnectOnTimeout: false,
      // Named for the workspace owner too: the chat's id alone could lead to another one.
      targetProjectId: syncFleetMarkedProjectId(machineKey: key, projectId: ""),
      attemptedLiveFailurePolicy: .preserveForManualRetry,
      queueWhenOffline: false
    )
    guard let object = raw as? [String: Any],
          let botId = object["botId"] as? String, BotRegistry.isBotId(botId) else {
      throw BotRegistryRefusal(message: "That computer answered without the new \(Brand.botNoun).")
    }
    return (botId, (object["sessionId"] as? String) ?? "")
  }

  private func sendBotScreenCommand(_ action: String, args: [String: Any], machineKey: String) async throws -> Any {
    if machineKey == workspaceMachineKey {
      return try await sendCommand(
        action: action,
        args: args,
        disconnectOnTimeout: false,
        attemptedLiveFailurePolicy: .preserveForManualRetry,
        queueWhenOffline: false
      )
    }
    return try await sendCommand(
      action: action,
      args: args,
      disconnectOnTimeout: false,
      targetProjectId: syncFleetMarkedProjectId(machineKey: machineKey, projectId: ""),
      attemptedLiveFailurePolicy: .preserveForManualRetry,
      queueWhenOffline: false
    )
  }
}

/// What a resting DAEX Cloud scout last had open, from the account's copy
/// (`GET /cloud/bots/:botId/copy`): a record of its last save, never live.
struct BotCopyToolUse: Decodable {
  struct Copy: Decodable {
    var toolUse: [SessionToolUse]?
    var savedAt: String?
    var ownerName: String?
    var tail: String?
  }
  var available: Bool
  var copy: Copy?
}

struct BotCopyTailTurn: Identifiable, Equatable {
  let id: Int
  let isUser: Bool
  let text: String
}

/// Parses the account copy's `tail` (`User: …` / `Assistant: …` lines, matching
/// the shared TypeScript `ctoTailParser`) so a scout moved onto DAEX Cloud
/// shows its carried conversation on iPhone even before its new cloud computer boots.
func parseBotCopyTailTurns(_ tail: String?) -> [BotCopyTailTurn] {
  guard let raw = tail?.replacingOccurrences(of: "\r\n", with: "\n").trimmingCharacters(in: .whitespacesAndNewlines),
        !raw.isEmpty
  else { return [] }
  var turns: [BotCopyTailTurn] = []
  var currentIsUser: Bool?
  var currentLines: [String] = []

  func flush() {
    guard let isUser = currentIsUser else { return }
    let text = currentLines.joined(separator: "\n").trimmingCharacters(in: .whitespacesAndNewlines)
    if !text.isEmpty {
      turns.append(BotCopyTailTurn(id: turns.count, isUser: isUser, text: text))
    }
    currentIsUser = nil
    currentLines = []
  }

  for rawLine in raw.components(separatedBy: "\n") {
    let trimmedLine = rawLine.trimmingCharacters(in: .whitespaces)
    if trimmedLine.hasPrefix("Earlier, on "), trimmedLine.hasSuffix(":") {
      continue
    }
    if rawLine.hasPrefix("User:") {
      flush()
      currentIsUser = true
      let rest = String(rawLine.dropFirst(5))
      currentLines = [rest.hasPrefix(" ") ? String(rest.dropFirst()) : rest]
      continue
    }
    if rawLine.hasPrefix("Assistant:") {
      flush()
      currentIsUser = false
      let rest = String(rawLine.dropFirst(10))
      currentLines = [rest.hasPrefix(" ") ? String(rest.dropFirst()) : rest]
      continue
    }
    if currentIsUser != nil {
      currentLines.append(rawLine)
    }
  }
  flush()
  return turns
}

extension CloudServerClient {
  /// The scout's account copy's tool list; reads with no wake. A project
  /// CTO's copy is its project's (`origin`).
  func botCopyToolUse(botId: String, origin: String?) async throws -> BotCopyToolUse {
    var query: [URLQueryItem] = []
    if let origin = nonEmptyTrimmed(origin) { query.append(URLQueryItem(name: "origin", value: origin)) }
    return try decode(BotCopyToolUse.self, from: try await send("GET", "cloud/bots/\(segment(botId))/copy", query: query))
  }
}

// MARK: - Which models a scout runs on

/// Whether a scout can run on `provider`: the CTO's providers (one that takes
/// a new message mid-turn), wherever it runs (desktop `botMayRunOnProvider`).
/// OpenCode included: checked live in the bots scope on 2026-12-03.
func botProviderAllowed(_ provider: String) -> Bool {
  providerSupportsLiveRedirect(providerFamilyKey(provider))
}

/// Why a scout can't run on this model, as one plain sentence, or nil when it
/// can (desktop `botBrainRefusal`). An id this build can't place is nil: the
/// home checks it against its own list.
func botBrainRefusal(modelId: String?) -> String? {
  guard let id = nonEmptyTrimmed(modelId) else { return nil }
  let provider = providerFamilyKey(workComposerRuntimeProvider(forModelId: id, currentProvider: ""))
  if botProviderAllowed(provider) { return nil }
  return "A \(Brand.botNoun) runs only on \(botProviderListText(ctoLiveRedirectProviders)) models, which take a new message mid-turn."
}

/// What a screen shows for a scout whose stored model its home won't run, or
/// nil when it is fine: it keeps working on its home's default model until
/// the person picks another.
func botBrainNotice(_ brain: BotBrain?) -> String? {
  botBrainRefusal(modelId: brain?.modelId)
    .map { "\($0) It uses its home's default model until you pick another." }
}

/// "Claude, Codex, OpenCode, Copilot or Antigravity" (desktop `fallbackProviderListText`).
func botProviderListText(_ providers: [String]) -> String {
  let labels = providers.map { provider -> String in
    switch provider {
    case "copilot": return "Copilot"
    default: return providerLabel(provider)
    }
  }
  guard labels.count > 1, let last = labels.last else { return labels.first ?? "" }
  return "\(labels.dropLast().joined(separator: ", ")) or \(last)"
}

extension SyncService {
  /// A plain chat's pin id (`chat:<machineKey>:<sessionId>`), named by its
  /// machine's account directory key, the same on every client; nil while
  /// that key isn't known (such a chat can't be pinned or show a pin).
  func chatPinId(fleetKey: String?, sessionId: String) -> String? {
    guard let fleetKey = fleetKey ?? workspaceMachineKey else { return nil }
    let accountKey = fleetKey.hasPrefix(ADECloudMachine.savedFleetKeyPrefix)
      ? String(fleetKey.dropFirst(ADECloudMachine.savedFleetKeyPrefix.count))
      : AccountService.shared.accountMachineKey(forFleetKey: fleetKey)
    return BotRegistry.chatPinId(machineKey: accountKey, sessionId: sessionId)
  }
}
