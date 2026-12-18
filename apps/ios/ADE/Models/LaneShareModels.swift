import Foundation

// The owner's lane sharing, as the lane's machine answers it (`laneShare.*`
// sync commands, `apps/ade-cli/src/services/sync/laneShareHostService.ts`).
// The shapes mirror `apps/desktop/src/shared/types/laneShare.ts` and the
// rights mirror `apps/desktop/src/shared/laneShareRights.ts`. The host is
// the only authority: these rules only draw the sheet (the preset a rights
// object reads as, its risk), and the host checks every write again.

// MARK: - Rights

/// The tool domains a share has a switch for (`LANE_SHARE_TOOL_DOMAINS`).
let laneShareToolDomains: [String] = [
  "file", "git", "diff", "pr", "terminal",
  "built_in_browser", "ios_simulator", "mac_desktop", "android_emulator", "app_control",
]

/// What each tool switch lets a guest read (`LANE_SHARE_TOOL_READS`). Empty: nothing yet.
let laneShareToolReads: [String: [String]] = [
  "file": ["List and read the lane's files (ignored files stay hidden)", "Search the lane's files"],
  "git": ["Read the lane's commits and file history"],
  "diff": ["Read the lane's uncommitted and branch changes"],
  "pr": ["Read the lane's pull request"],
]

/// Tool domains with a guest viewer surface today (`LANE_SHARE_GUEST_UI_TOOL_DOMAINS`).
let laneShareGuestUIToolDomains: Set<String> = ["diff"]

let laneShareToolTitles: [String: String] = [
  "file": "Files", "git": "Git history", "diff": "Changes", "pr": "Pull request",
  "terminal": "Terminals", "built_in_browser": "Built-in browser", "ios_simulator": "iOS simulator",
  "mac_desktop": "Mac desktop", "android_emulator": "Android emulator", "app_control": "App control",
]

/// The tool names a risk reason uses (`TOOL_LABELS`).
private let laneShareToolLabels: [String: String] = [
  "file": "files", "git": "git history", "diff": "changes", "pr": "pull request",
  "terminal": "terminals", "built_in_browser": "built-in browser", "ios_simulator": "iOS simulator",
  "mac_desktop": "Mac desktop", "android_emulator": "Android emulator", "app_control": "app control",
]

/// Permission modes a guest turn may run in (`AGENT_CHAT_PERMISSION_MODE_VALUES`).
let laneSharePermissionModes: [String] = ["default", "auto", "plan", "edit", "full-auto", "config-toml"]
let laneShareModeTitles: [String: String] = [
  "default": "Ask first", "plan": "Plan mode", "auto": "Auto", "edit": "Edit",
  "full-auto": "Full auto", "config-toml": "Provider config",
]
let laneShareReasoningLevels: [String] = ["low", "medium", "high", "xhigh", "max"]
let laneShareReasoningTitles: [String: String] = [
  "low": "Low", "medium": "Medium", "high": "High", "xhigh": "Extra high", "max": "Max",
]

/// The most guests one lane can have (`LANE_SHARE_MAX_GUESTS_PER_LANE`).
let laneShareMaxGuests = 5

/// A coding key by name, for the lossy decoders here and in `LaneShareLinkModels.swift`.
struct LaneShareKey: CodingKey {
  var stringValue: String
  var intValue: Int? { nil }
  init(_ string: String) { stringValue = string }
  init?(stringValue: String) { self.stringValue = stringValue }
  init?(intValue: Int) { nil }
}

private extension KeyedDecodingContainer where K == LaneShareKey {
  /// Only an exact `true` turns a switch on (`parseLaneShareRights`).
  func flag(_ key: String) -> Bool {
    (try? decodeIfPresent(Bool.self, forKey: LaneShareKey(key))) == true
  }

  func group(_ key: String) -> KeyedDecodingContainer<LaneShareKey>? {
    try? nestedContainer(keyedBy: LaneShareKey.self, forKey: LaneShareKey(key))
  }

  func strings(_ key: String, allowed: Set<String>? = nil) -> [String] {
    guard let raw = try? decodeIfPresent([LaneShareLossyString].self, forKey: LaneShareKey(key)) else { return [] }
    var out: [String] = []
    for entry in raw {
      guard let text = entry.value?.trimmingCharacters(in: .whitespacesAndNewlines),
            !text.isEmpty, text.count <= 200,
            allowed?.contains(text) ?? true,
            !out.contains(text) else { continue }
      out.append(text)
      if out.count >= 32 { break }
    }
    return out
  }

  func limit(_ key: String) -> Int? {
    guard let value = try? decodeIfPresent(Double.self, forKey: LaneShareKey(key)),
          value >= 0, value == value.rounded() else { return nil }
    return Int(min(value, 1_000_000))
  }
}

private struct LaneShareLossyString: Decodable {
  let value: String?
  init(from decoder: Decoder) throws {
    value = try? decoder.singleValueContainer().decode(String.self)
  }
}

/// `LaneShareRights`. Decoded like `parseLaneShareRights`: unknown keys are
/// dropped and only an exact `true` turns a switch on.
struct LaneShareRights: Decodable, Equatable {
  struct See: Equatable {
    var chats = false
    var subagentChats = false
    var cliSessions = false
    var shells = false
    var historyBeforeShare = false
  }

  struct Speak: Equatable {
    var comment = false
    var drafts = false
    var send = false
    var steer = false
    var interruptAnyTurn = false
  }

  struct Run: Equatable {
    var startChats = false
    var startCliSessions = false
    var typeInCliSessions = false
    var models: [String] = []
    var reasoningLevels: [String] = []
    var permissionModes: [String] = []
  }

  struct Decide: Equatable {
    var approvals = false
    var questions = false
  }

  struct Limits: Equatable {
    var messagesPerDay: Int?
    var messagesTotal: Int?
    /// Epoch ms.
    var endsAt: Double?
  }

  struct Privacy: Equatable {
    var hideMachines = false
    var hideModels = false
  }

  var version = 1
  var see = See()
  var speak = Speak()
  var run = Run()
  var decide = Decide()
  var tools: [String: Bool] = Dictionary(uniqueKeysWithValues: laneShareToolDomains.map { ($0, false) })
  var limits = Limits()
  var privacy = Privacy()

  init() {}

  init(from decoder: Decoder) throws {
    self.init()
    guard let root = try? decoder.container(keyedBy: LaneShareKey.self) else { return }
    if let see = root.group("see") {
      self.see = See(
        chats: see.flag("chats"),
        subagentChats: see.flag("subagentChats"),
        cliSessions: see.flag("cliSessions"),
        shells: see.flag("shells"),
        historyBeforeShare: see.flag("historyBeforeShare")
      )
    }
    if let speak = root.group("speak") {
      self.speak = Speak(
        comment: speak.flag("comment"),
        drafts: speak.flag("drafts"),
        send: speak.flag("send"),
        steer: speak.flag("steer"),
        interruptAnyTurn: speak.flag("interruptAnyTurn")
      )
    }
    if let run = root.group("run") {
      self.run = Run(
        startChats: run.flag("startChats"),
        startCliSessions: run.flag("startCliSessions"),
        typeInCliSessions: run.flag("typeInCliSessions"),
        models: run.strings("models"),
        reasoningLevels: run.strings("reasoningLevels"),
        permissionModes: run.strings("permissionModes", allowed: Set(laneSharePermissionModes))
      )
    }
    if let decide = root.group("decide") {
      self.decide = Decide(approvals: decide.flag("approvals"), questions: decide.flag("questions"))
    }
    if let tools = root.group("tools") {
      for domain in laneShareToolDomains { self.tools[domain] = tools.flag(domain) }
    }
    if let limits = root.group("limits") {
      let endsAt = try? limits.decodeIfPresent(Double.self, forKey: LaneShareKey("endsAt"))
      self.limits = Limits(
        messagesPerDay: limits.limit("messagesPerDay"),
        messagesTotal: limits.limit("messagesTotal"),
        endsAt: endsAt.flatMap { $0 > 0 && $0.isFinite ? $0 : nil }
      )
    }
    if let privacy = root.group("privacy") {
      self.privacy = Privacy(hideMachines: privacy.flag("hideMachines"), hideModels: privacy.flag("hideModels"))
    }
  }

  func tool(_ domain: String) -> Bool { tools[domain] == true }

  /// The rights as command args (the host parses them again).
  var commandArgs: [String: Any] {
    func optional(_ value: Int?) -> Any { value.map { $0 as Any } ?? NSNull() }
    return [
      "version": version,
      "see": [
        "chats": see.chats, "subagentChats": see.subagentChats, "cliSessions": see.cliSessions,
        "shells": see.shells, "historyBeforeShare": see.historyBeforeShare,
      ],
      "speak": [
        "comment": speak.comment, "drafts": speak.drafts, "send": speak.send,
        "steer": speak.steer, "interruptAnyTurn": speak.interruptAnyTurn,
      ],
      "run": [
        "startChats": run.startChats, "startCliSessions": run.startCliSessions,
        "typeInCliSessions": run.typeInCliSessions, "models": run.models,
        "reasoningLevels": run.reasoningLevels, "permissionModes": run.permissionModes,
      ],
      "decide": ["approvals": decide.approvals, "questions": decide.questions],
      "tools": Dictionary(uniqueKeysWithValues: laneShareToolDomains.map { ($0, tool($0)) }),
      "limits": [
        "messagesPerDay": optional(limits.messagesPerDay),
        "messagesTotal": optional(limits.messagesTotal),
        "endsAt": limits.endsAt.map { NSNumber(value: Int64($0.rounded())) as Any } ?? NSNull(),
      ],
      "privacy": ["hideMachines": privacy.hideMachines, "hideModels": privacy.hideModels],
    ]
  }
}

// MARK: - Presets and risk

enum LaneSharePreset: String, CaseIterable, Identifiable {
  case watch, comment, suggest, collaborate
  var id: String { rawValue }

  var title: String {
    switch self {
    // The words people see, the same on the computer: View, Feedback, Collaborate.
    case .watch: return "View"
    case .comment: return "Comment"
    case .suggest: return "Feedback"
    case .collaborate: return "Collaborate"
    }
  }

  /// `laneSharePresetRights`.
  var rights: LaneShareRights {
    var rights = LaneShareRights()
    rights.see = .init(chats: true, subagentChats: true, cliSessions: true, shells: true, historyBeforeShare: false)
    if self == .watch { return rights }
    rights.speak.comment = true
    if self == .comment { return rights }
    rights.speak.drafts = true
    if self == .suggest { return rights }
    rights.speak.send = true
    rights.speak.steer = true
    rights.run.startChats = true
    rights.run.permissionModes = ["default", "plan"]
    rights.limits.messagesPerDay = 50
    return rights
  }
}

enum LaneShareRiskLevel: String, Decodable {
  case low, medium, high

  init(from decoder: Decoder) throws {
    let raw = (try? decoder.singleValueContainer().decode(String.self)) ?? ""
    self = LaneShareRiskLevel(rawValue: raw) ?? .high
  }

  var title: String {
    switch self {
    case .low: return "Low risk"
    case .medium: return "Medium risk"
    case .high: return "High risk"
    }
  }
}

struct LaneShareRisk: Decodable, Equatable {
  var level: LaneShareRiskLevel
  var reasons: [String]

  init(level: LaneShareRiskLevel, reasons: [String]) {
    self.level = level
    self.reasons = reasons
  }

  init(from decoder: Decoder) throws {
    let container = try decoder.container(keyedBy: LaneShareKey.self)
    level = (try? container.decode(LaneShareRiskLevel.self, forKey: LaneShareKey("level"))) ?? .high
    reasons = container.strings("reasons")
  }
}

extension LaneShareRights {
  /// `laneShareRiskLevel`: high-risk reasons first, then medium, then notes
  /// that inform without moving the level.
  var risk: LaneShareRisk {
    var high: [String] = []
    var medium: [String] = []
    if run.typeInCliSessions { high.append("CLI typing has the same access as a local shell.") }
    if run.startCliSessions { high.append("Can start CLI sessions.") }
    if decide.approvals { high.append("Can approve agent commands and file edits.") }
    if tool("terminal") { high.append("Terminal tools are enabled.") }
    let turns = speak.send || speak.steer || run.startChats
    if turns {
      let askFirstOnly = !run.permissionModes.isEmpty && run.permissionModes.allSatisfy { $0 == "default" || $0 == "plan" }
      if !askFirstOnly {
        high.append("Can run tools without your approval. Set permission mode to Ask first to lower risk.")
      }
      medium.append("Can run agent turns using your provider sign-ins.")
    }
    if speak.interruptAnyTurn { medium.append("Can stop or steer anyone's turns.") }
    if run.startChats { medium.append("Can start new chats.") }
    if decide.questions { medium.append("Can answer agent questions.") }
    if see.historyBeforeShare { medium.append("Can read history from before the share.") }
    for domain in laneShareToolDomains where domain != "terminal" && tool(domain) {
      let label = laneShareToolLabels[domain] ?? domain
      medium.append((laneShareToolReads[domain]?.isEmpty == false)
        ? "Can read \(label)."
        : "\(label.prefix(1).uppercased())\(label.dropFirst()) switch is on (no access yet).")
    }
    let level: LaneShareRiskLevel = !high.isEmpty ? .high : (!medium.isEmpty ? .medium : .low)
    var notes: [String] = []
    if speak.send || speak.steer || run.startChats || run.startCliSessions || run.typeInCliSessions {
      notes.append("The agent can read files the guest cannot open directly.")
      if limits.messagesPerDay == nil && limits.messagesTotal == nil {
        notes.append("No message limit. Each guest turn uses your provider sign-ins.")
      }
    }
    return LaneShareRisk(level: level, reasons: high + medium + notes)
  }

  /// `laneShareLowRiskSummary`: what a low-risk share lets the person do.
  var lowRiskSummary: String {
    var seen: [String] = []
    if see.chats { seen.append(see.subagentChats ? "chats and subagent chats" : "chats") }
    if see.cliSessions { seen.append("CLI sessions") }
    if see.shells { seen.append("read-only shells") }
    let seeText: String
    if seen.isEmpty {
      seeText = "Cannot see chats or terminals yet."
    } else if seen.count == 1 {
      seeText = "Can see \(seen[0])."
    } else {
      seeText = "Can see \(seen.dropLast().joined(separator: ", ")) and \(seen[seen.count - 1])."
    }
    if !speak.comment && !speak.drafts { return "Read-only. \(seeText)" }
    let act = speak.comment && speak.drafts
      ? "Can comment and draft messages for you to send."
      : speak.comment ? "Can comment on replies." : "Can draft messages for you to send."
    return "\(seeText) \(act) Cannot start agent turns."
  }

  /// The risk line under the access level: the reasons, or the low-risk summary.
  var riskDetail: String {
    let risk = risk
    return risk.reasons.isEmpty ? lowRiskSummary : risk.reasons.joined(separator: " ")
  }

  /// Every switch of `preset` that is on is also on here (`covers`).
  private func covers(_ preset: LaneShareRights) -> Bool {
    let pairs: [(Bool, Bool)] = [
      (preset.see.chats, see.chats), (preset.see.subagentChats, see.subagentChats),
      (preset.see.cliSessions, see.cliSessions), (preset.see.shells, see.shells),
      (preset.see.historyBeforeShare, see.historyBeforeShare),
      (preset.speak.comment, speak.comment), (preset.speak.drafts, speak.drafts),
      (preset.speak.send, speak.send), (preset.speak.steer, speak.steer),
      (preset.speak.interruptAnyTurn, speak.interruptAnyTurn),
      (preset.decide.approvals, decide.approvals), (preset.decide.questions, decide.questions),
      (preset.run.startChats, run.startChats),
    ]
    return pairs.allSatisfy { want, have in !want || have }
  }

  /// `laneSharePresetLabel`: the largest preset whose switches are all on.
  var presetLabel: LaneSharePreset {
    LaneSharePreset.allCases.reversed().first { covers($0.rights) } ?? .watch
  }

  /// `withLaneSharePreset`: a preset's rights; privacy, end date, and picked Collaborate models stay.
  func withPreset(_ preset: LaneSharePreset) -> LaneShareRights {
    var next = preset.rights
    if preset == .collaborate, !run.models.isEmpty {
      next.run.models = run.models
    }
    next.privacy = privacy
    next.limits.endsAt = limits.endsAt
    return next
  }

  /// `laneShareRightsPreset`: the preset these rights match, or nil (Custom).
  var matchingPreset: LaneSharePreset? {
    let label = presetLabel
    var expected = withPreset(label)
    // Picking allowed models on Collaborate is expected so "New chat" works out of the box.
    if label == .collaborate { expected.run.models = run.models }
    return expected.modesAsSet == modesAsSet ? label : nil
  }

  /// Permission modes compared as a set: turning Ask first off and on keeps Collaborate.
  private var modesAsSet: LaneShareRights {
    var copy = self
    copy.run.permissionModes = Array(Set(run.permissionModes)).sorted()
    return copy
  }

  /// The same rights, whatever the order of the permission modes.
  func sameRights(_ other: LaneShareRights) -> Bool { modesAsSet == other.modesAsSet }

  /// An owner's edit as changes only: each right this edit changed from
  /// `base` (the rights it started from) lands on `latest`; every right it
  /// did not touch keeps `latest`'s value. So a right turned off elsewhere
  /// after the edit began stays off unless this edit turned it on.
  func changes(from base: LaneShareRights, appliedTo latest: LaneShareRights) -> LaneShareRights {
    var next = latest
    func take<Value: Equatable>(_ path: WritableKeyPath<LaneShareRights, Value>) {
      if self[keyPath: path] != base[keyPath: path] { next[keyPath: path] = self[keyPath: path] }
    }
    func takeList(_ path: WritableKeyPath<LaneShareRights, [String]>) {
      if Set(self[keyPath: path]) != Set(base[keyPath: path]) { next[keyPath: path] = self[keyPath: path] }
    }
    take(\.see.chats); take(\.see.subagentChats); take(\.see.cliSessions); take(\.see.shells)
    take(\.see.historyBeforeShare)
    take(\.speak.comment); take(\.speak.drafts); take(\.speak.send); take(\.speak.steer)
    take(\.speak.interruptAnyTurn)
    take(\.run.startChats); take(\.run.startCliSessions); take(\.run.typeInCliSessions)
    takeList(\.run.models); takeList(\.run.reasoningLevels); takeList(\.run.permissionModes)
    take(\.decide.approvals); take(\.decide.questions)
    for domain in Set(tools.keys).union(base.tools.keys) where tools[domain] != base.tools[domain] {
      next.tools[domain] = tools[domain]
    }
    take(\.limits.messagesPerDay); take(\.limits.messagesTotal); take(\.limits.endsAt)
    take(\.privacy.hideMachines); take(\.privacy.hideModels)
    return next
  }

  /// "Watch", or "Custom".
  var accessTitle: String { matchingPreset?.title ?? "Custom" }

  /// `laneShareRightsForHost`: CLI typing off where the lane's machine cannot offer it.
  func forHost(_ cliTyping: LaneShareCliTyping?) -> LaneShareRights {
    guard cliTyping?.available == false, run.typeInCliSessions else { return self }
    var next = self
    next.run.typeInCliSessions = false
    return next
  }
}

// MARK: - The owner's list

/// Whether the lane's machine lets a guest type into a CLI (`LaneShareCliTyping`).
struct LaneShareCliTyping: Decodable, Equatable {
  var available: Bool
  /// `windows_host`.
  var reason: String?

  init(available: Bool, reason: String?) {
    self.available = available
    self.reason = reason
  }

  init(from decoder: Decoder) throws {
    let container = try decoder.container(keyedBy: LaneShareKey.self)
    // Only an exact false takes the switch away; an older host sends nothing.
    available = (try? container.decodeIfPresent(Bool.self, forKey: LaneShareKey("available"))) != false
    reason = try? container.decodeIfPresent(String.self, forKey: LaneShareKey("reason"))
  }
}

/// `LaneShareUsageView`, on the host's clock.
struct LaneShareUsage: Decodable, Equatable {
  var total: Int
  var today: Int
  var messagesLeftToday: Int?
  var messagesLeftTotal: Int?
  var dailyResetAt: Double?
}

/// `LaneShareGivenEntry`: one share as the owner's list shows it.
struct LaneShareGivenEntry: Decodable, Equatable, Identifiable {
  var grantId: String
  var laneId: String
  var receiverEmail: String?
  /// Their account name, once they accepted (the directory's).
  var receiverLabel: String? = nil
  /// A GitHub-bound invite's handle.
  var receiverGithubLogin: String? = nil
  /// How the share was made: `email`, `github`, `link` or `request`.
  var origin: String? = nil
  /// When they were last connected (ms), for "Last seen".
  var lastSeenAt: Double? = nil
  /// The share ends once the lane's pull request merges.
  var endsWhenPrMerges: Bool? = nil
  /// `pending`, `active`, `revoked`, `left`, `expired`, `ended`.
  var state: String
  var endsAt: Double?
  var createdAt: Double?
  var acceptedAt: Double?
  var inviteExpiresAt: Double?
  var link: String?
  var repoKey: String?
  var projectLabel: String?
  var laneLabel: String?
  var preset: String?
  var directoryRisk: LaneShareRiskLevel?
  var machineKey: String?
  var local: Bool
  var rights: LaneShareRights?
  var needsRights: Bool
  var risk: LaneShareRisk?
  var usage: LaneShareUsage?
  var connectedDevices: Int
  /// `active`, `archived`, `missing`, `unknown`.
  var laneState: String?
  /// `person` or `agent`.
  var createdBy: String?

  var id: String { grantId }

  /// Display name first, else email, else GitHub handle, else `fallback` (`laneShareGuestLabel`).
  func guestLabel(fallback: String = "Guest") -> String {
    if let label = receiverLabel?.trimmingCharacters(in: .whitespacesAndNewlines), !label.isEmpty { return label }
    if let email = receiverEmail?.trimmingCharacters(in: .whitespacesAndNewlines), !email.isEmpty { return email }
    if let login = receiverGithubLogin?.trimmingCharacters(in: .whitespacesAndNewlines), !login.isEmpty { return "@\(login)" }
    return fallback
  }

  init(
    grantId: String, laneId: String, receiverEmail: String?, receiverLabel: String? = nil, state: String,
    endsAt: Double? = nil, createdAt: Double? = nil, acceptedAt: Double? = nil, inviteExpiresAt: Double? = nil,
    link: String? = nil, repoKey: String? = nil, projectLabel: String? = nil, laneLabel: String? = nil,
    preset: String? = nil, directoryRisk: LaneShareRiskLevel? = nil, machineKey: String? = nil,
    local: Bool = true, rights: LaneShareRights? = nil, needsRights: Bool = false, risk: LaneShareRisk? = nil,
    usage: LaneShareUsage? = nil, connectedDevices: Int = 0, laneState: String? = "active", createdBy: String? = "person",
    receiverGithubLogin: String? = nil, origin: String? = nil, lastSeenAt: Double? = nil, endsWhenPrMerges: Bool? = nil
  ) {
    self.grantId = grantId
    self.laneId = laneId
    self.receiverEmail = receiverEmail
    self.receiverLabel = receiverLabel
    self.receiverGithubLogin = receiverGithubLogin
    self.origin = origin
    self.lastSeenAt = lastSeenAt
    self.endsWhenPrMerges = endsWhenPrMerges
    self.state = state
    self.endsAt = endsAt
    self.createdAt = createdAt
    self.acceptedAt = acceptedAt
    self.inviteExpiresAt = inviteExpiresAt
    self.link = link
    self.repoKey = repoKey
    self.projectLabel = projectLabel
    self.laneLabel = laneLabel
    self.preset = preset
    self.directoryRisk = directoryRisk
    self.machineKey = machineKey
    self.local = local
    self.rights = rights
    self.needsRights = needsRights
    self.risk = risk
    self.usage = usage
    self.connectedDevices = connectedDevices
    self.laneState = laneState
    self.createdBy = createdBy
  }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: LaneShareKey.self)
    func string(_ key: String) -> String? {
      (try? c.decodeIfPresent(String.self, forKey: LaneShareKey(key))).flatMap { $0 }
    }
    func number(_ key: String) -> Double? {
      (try? c.decodeIfPresent(Double.self, forKey: LaneShareKey(key))).flatMap { $0 }
    }
    guard let grantId = string("grantId") ?? string("id"), !grantId.isEmpty else {
      throw DecodingError.dataCorrupted(.init(codingPath: decoder.codingPath, debugDescription: "A lane share needs a grant id."))
    }
    self.grantId = grantId
    laneId = string("laneId") ?? ""
    receiverEmail = string("receiverEmail")
    receiverLabel = string("receiverLabel")
    receiverGithubLogin = string("receiverGithubLogin")
    origin = string("origin")
    lastSeenAt = number("lastSeenAt")
    endsWhenPrMerges = (try? c.decodeIfPresent(Bool.self, forKey: LaneShareKey("endsWhenPrMerges"))).flatMap { $0 }
    state = string("state") ?? "unknown"
    endsAt = number("endsAt")
    createdAt = number("createdAt")
    acceptedAt = number("acceptedAt")
    inviteExpiresAt = number("inviteExpiresAt")
    link = string("link")
    repoKey = string("repoKey")
    projectLabel = string("projectLabel")
    laneLabel = string("laneLabel")
    preset = string("preset")
    // Directory rows send `risk` as a string (`low`|`medium`|`high`); host rows send `directoryRisk` + `risk` object.
    directoryRisk = string("directoryRisk").flatMap(LaneShareRiskLevel.init(rawValue:))
      ?? string("risk").flatMap(LaneShareRiskLevel.init(rawValue:))
    machineKey = string("machineKey")
    local = c.flag("local")
    rights = (try? c.decodeIfPresent(LaneShareRights.self, forKey: LaneShareKey("rights"))).flatMap { $0 }
    needsRights = c.flag("needsRights")
    risk = (try? c.decodeIfPresent(LaneShareRisk.self, forKey: LaneShareKey("risk"))).flatMap { $0 }
    usage = (try? c.decodeIfPresent(LaneShareUsage.self, forKey: LaneShareKey("usage"))).flatMap { $0 }
    connectedDevices = (try? c.decodeIfPresent(Int.self, forKey: LaneShareKey("connectedDevices"))).flatMap { $0 } ?? 0
    laneState = string("laneState")
    createdBy = string("createdBy")
  }
}

/// `LaneShareListResult`. A row this build cannot read is skipped, never the list.
struct LaneShareListResult: Decodable, Equatable {
  var shares: [LaneShareGivenEntry]
  var cliTyping: LaneShareCliTyping?

  init(shares: [LaneShareGivenEntry], cliTyping: LaneShareCliTyping? = nil) {
    self.shares = shares
    self.cliTyping = cliTyping
  }

  init(from decoder: Decoder) throws {
    let container = try decoder.container(keyedBy: LaneShareKey.self)
    let rows = (try? container.decodeIfPresent([LaneShareLossyEntry].self, forKey: LaneShareKey("shares"))) ?? nil
    shares = (rows ?? []).compactMap(\.entry)
    cliTyping = (try? container.decodeIfPresent(LaneShareCliTyping.self, forKey: LaneShareKey("cliTyping"))).flatMap { $0 }
  }
}

private struct LaneShareLossyEntry: Decodable {
  let entry: LaneShareGivenEntry?
  init(from decoder: Decoder) throws {
    entry = try? LaneShareGivenEntry(from: decoder)
  }
}

/// The directory's answer to an invite (`LaneShareInviteDirectoryBody`).
struct LaneShareInviteDirectoryBody: Decodable, Equatable {
  struct GrantState: Decodable, Equatable {
    var state: String?
  }
  var refreshed: Bool?
  var emailSent: Bool?
  var emailNotSentReason: String?
  var link: String?
  var grant: GrantState?
}

struct LaneShareCreateResult: Decodable {
  var grantId: String
  var directory: LaneShareInviteDirectoryBody?
}

struct LaneShareUpdateRightsResult: Decodable {
  var grantId: String
  var appliedConnections: Int?
  var directorySynced: Bool?
  var directoryMessage: String?
}

struct LaneShareRevokeResult: Decodable {
  var grantId: String
  var closedConnections: Int?
  var removedQueuedMessages: Int?
  /// False: closed on the lane's computer, but the directory did not record it.
  var directoryRevoked: Bool?
  var directoryMessage: String?
}

struct LaneShareResendResult: Decodable {
  var grantId: String
  var directory: LaneShareInviteDirectoryBody?
}

// MARK: - Words

extension LaneShareGivenEntry {
  /// Shares that give access (or will): pending or active.
  var isLive: Bool { state == "pending" || state == "active" }

  var isHereNow: Bool { state == "active" && connectedDevices > 0 }

  func inviteExpired(now: Date = Date()) -> Bool {
    state == "expired" || (state == "pending" && (inviteExpiresAt.map { $0 <= now.timeIntervalSince1970 * 1000 } ?? false))
  }

  /// `laneShareStateLabel`: the lane's own state first, then the share's.
  func stateLabel(now: Date = Date()) -> (text: String, tone: LaneShareTone) {
    if laneState == "missing" { return ("Lane deleted", .crit) }
    if laneState == "archived" && isLive { return ("Paused", .warn) }
    if needsRights { return ("Needs rights", .warn) }
    if isHereNow { return ("Here now", .ok) }
    if inviteExpired(now: now) { return ("Invite expired", .warn) }
    switch state {
    case "pending": return ("Invite sent", .neutral)
    case "active": return ("Active", .neutral)
    case "ended", "revoked": return ("Ended", .neutral)
    case "left": return ("Left", .neutral)
    default: return (state.capitalized, .neutral)
    }
  }

  /// `laneShareAccessText`: from the rights here (Custom too), else the directory's label.
  var accessTitle: String {
    if let rights { return rights.accessTitle }
    return LaneSharePreset(rawValue: preset ?? "")?.title ?? "Custom"
  }

  /// `laneShareUsageText`: "12 of 50 today", "12 of 200", "12 messages"; nil when nothing was counted.
  var usageText: String? {
    guard let usage else { return nil }
    if let perDay = rights?.limits.messagesPerDay { return "\(usage.today) of \(perDay) today" }
    if let total = rights?.limits.messagesTotal { return "\(usage.total) of \(total)" }
    return "\(usage.total) message\(usage.total == 1 ? "" : "s")"
  }

  /// "38 messages left today", only with a daily limit.
  var messagesLeftTodayText: String? {
    guard let left = usage?.messagesLeftToday else { return nil }
    return "\(left) message\(left == 1 ? "" : "s") left today"
  }

  /// Only a live share of the machine that answered, on a lane that still exists, can change.
  var isEditable: Bool { local && isLive && laneState != "missing" }
}

enum LaneShareTone: Equatable {
  case neutral, ok, warn, crit
}

/// "No end date" / "Ends Dec 3, 4:30 PM" (`formatLaneShareEnd`).
func laneShareEndText(_ endsAt: Double?) -> String {
  guard let endsAt else { return "No end date" }
  let date = Date(timeIntervalSince1970: endsAt / 1000)
  return "Ends \(date.formatted(.dateTime.month(.abbreviated).day().hour().minute()))"
}

/// The quick end choices (`laneShareQuickEnds`), epoch ms.
enum LaneShareQuickEnd: String, CaseIterable, Identifiable {
  case hour, today, week, noEnd
  var id: String { rawValue }

  var title: String {
    switch self {
    case .hour: return "1 hour"
    case .today: return "Today"
    case .week: return "1 week"
    case .noEnd: return "No end"
    }
  }

  func endsAt(now: Date = Date()) -> Double? {
    switch self {
    case .hour: return (now.timeIntervalSince1970 + 3600) * 1000
    case .today:
      let end = Calendar.current.date(bySettingHour: 23, minute: 59, second: 59, of: now) ?? now
      return max(end, now.addingTimeInterval(60)).timeIntervalSince1970 * 1000
    case .week: return (now.timeIntervalSince1970 + 7 * 86_400) * 1000
    case .noEnd: return nil
    }
  }
}

/// A short line about the invite email of a create or re-send (`laneShareEmailNote`).
func laneShareEmailNote(_ directory: LaneShareInviteDirectoryBody?) -> String? {
  guard let directory, directory.emailSent == false, let reason = directory.emailNotSentReason else { return nil }
  switch reason {
  case "not_configured":
    return "Invite emails aren't set up yet. Copy the link to share it."
  case "rate_limited":
    return "Email rate-limited (10 min cooldown). The link still works."
  default:
    return "Couldn't send the invite email. Copy the link to share it."
  }
}

/// The plain sentence for a lane share error code the host sends
/// (`LANE_SHARE_ERROR_TEXT` and `laneShareProblem`); nil: the host's own message.
func laneShareErrorText(code: String?) -> String? {
  switch code {
  case "signed_out", "unauthorized":
    return "Sign in to \(Brand.name) on the lane's computer to share."
  case "no_directory":
    return "Sign in to \(Brand.name) on the lane's computer, then try again."
  case "unavailable":
    return "Can't reach \(Brand.name) right now. Try again in a moment."
  case "rate_limited":
    return "Too many attempts. Wait a moment and try again."
  case "guest_limit":
    return "This lane is at its guest limit (\(laneShareMaxGuests))."
  case "share_closed":
    return "This share has ended."
  case "lane_sharing_unavailable":
    return "Lane sharing isn't available yet."
  default:
    return nil
  }
}

// MARK: - GitHub collaborator invite, lane settings, and default rights

/// A GitHub account picked from repository collaborators (`LaneShareGithubReceiver`).
struct LaneShareGithubReceiver: Equatable, Hashable, Sendable {
  /// GitHub's numeric user id as a decimal string.
  var id: String
  /// Display handle without leading `@`.
  var login: String

  var commandArgs: [String: Any] {
    ["id": id, "login": login]
  }
}

/// A repository collaborator suggestion for `@github` invites.
struct LaneShareCollaborator: Identifiable, Equatable, Hashable, Sendable, Decodable {
  var id: String
  var login: String
  var avatarUrl: String?

  var receiver: LaneShareGithubReceiver {
    LaneShareGithubReceiver(id: id, login: login)
  }

  init(id: String, login: String, avatarUrl: String? = nil) {
    self.id = id
    self.login = login
    self.avatarUrl = avatarUrl
  }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: LaneShareKey.self)
    let idString: String? = {
      if let s = try? c.decodeIfPresent(String.self, forKey: LaneShareKey("id")), !s.isEmpty { return s }
      if let n = try? c.decodeIfPresent(Int64.self, forKey: LaneShareKey("id")), n > 0 { return String(n) }
      return nil
    }()
    guard let id = idString,
          let login = (try? c.decodeIfPresent(String.self, forKey: LaneShareKey("login"))).flatMap({ $0 }),
          !login.isEmpty else {
      throw DecodingError.dataCorrupted(.init(codingPath: decoder.codingPath, debugDescription: "A collaborator needs an id and login."))
    }
    self.id = id
    self.login = login
    avatarUrl = (try? c.decodeIfPresent(String.self, forKey: LaneShareKey("avatar_url"))).flatMap { $0 }
      ?? (try? c.decodeIfPresent(String.self, forKey: LaneShareKey("avatarUrl"))).flatMap { $0 }
  }
}

/// Per-lane cloud guest-wake settings (`laneShare.laneSettings` / `laneShare.setLaneSettings`).
struct LaneShareLaneSettings: Decodable, Equatable, Sendable {
  var laneId: String
  var guestWake: Bool
  var guestWakeMinutes: Int
  var usedMinutesToday: Int

  init(laneId: String, guestWake: Bool = false, guestWakeMinutes: Int = 120, usedMinutesToday: Int = 0) {
    self.laneId = laneId
    self.guestWake = guestWake
    self.guestWakeMinutes = guestWakeMinutes
    self.usedMinutesToday = usedMinutesToday
  }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: LaneShareKey.self)
    laneId = (try? c.decodeIfPresent(String.self, forKey: LaneShareKey("laneId"))).flatMap { $0 } ?? ""
    guestWake = (try? c.decodeIfPresent(Bool.self, forKey: LaneShareKey("guestWake"))) == true
    guestWakeMinutes = (try? c.decodeIfPresent(Int.self, forKey: LaneShareKey("guestWakeMinutes"))) ?? 120
    usedMinutesToday = (try? c.decodeIfPresent(Int.self, forKey: LaneShareKey("usedMinutesToday"))) ?? 0
  }
}

/// The account's default rights for new shares (`laneShare.defaultRights`, scope `all`).
struct LaneShareDefaults: Equatable, Sendable {
  /// `"watch"`, `"comment"`, `"suggest"`, `"collaborate"`, or `"custom"`.
  var preset: String
  var rights: LaneShareRights

  static let fallback = LaneShareDefaults(preset: "comment", rights: LaneSharePreset.comment.rights)

  init(preset: String, rights: LaneShareRights) {
    self.preset = preset
    var clean = rights
    clean.limits.endsAt = nil
    self.rights = clean
  }

  static func parse(raw: Any?) -> LaneShareDefaults {
    guard let dict = raw as? [String: Any],
          let rightsObj = dict["rights"],
          let data = try? JSONSerialization.data(withJSONObject: rightsObj),
          var parsedRights = try? JSONDecoder().decode(LaneShareRights.self, from: data) else {
      return .fallback
    }
    parsedRights.limits.endsAt = nil
    let rawPreset = dict["preset"] as? String
    let validPresets = Set(["watch", "comment", "suggest", "collaborate"])
    let preset = rawPreset.flatMap { validPresets.contains($0) ? $0 : nil } ?? "custom"
    return LaneShareDefaults(preset: preset, rights: parsedRights)
  }

  var settingsValue: [String: Any] {
    var clean = rights
    clean.limits.endsAt = nil
    return [
      "preset": preset,
      "rights": clean.commandArgs,
    ]
  }
}

extension LaneShareRights: Sendable {}
extension LaneShareRights.See: Sendable {}
extension LaneShareRights.Speak: Sendable {}
extension LaneShareRights.Run: Sendable {}
extension LaneShareRights.Decide: Sendable {}
extension LaneShareRights.Limits: Sendable {}
extension LaneShareRights.Privacy: Sendable {}
extension LaneSharePreset: Sendable {}
extension LaneShareRiskLevel: Sendable {}
extension LaneShareRisk: Sendable {}
extension LaneShareCliTyping: Sendable {}
extension LaneShareUsage: Sendable {}
extension LaneShareGivenEntry: Sendable {}
extension LaneShareListResult: Sendable {}
extension LaneShareTone: Sendable {}
