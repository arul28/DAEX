import Foundation

// Guest-side and account-directory lane-sharing models on iOS.
// Wire shapes mirror:
//   - `apps/desktop/src/shared/types/laneShare.ts`
//   - `apps/desktop/src/shared/laneShareGuestDirectory.ts`
//   - `apps/desktop/src/shared/laneShareRights.ts`
//   - `apps/desktop/src/shared/laneShareMove.ts`
//   - `apps/account-directory/src/laneShares/linksContract.ts`
//
// Everything from the directory or from another person's computer is untrusted:
// decoders are defensive and lossy so one unexpected field never fails a list.

/// A directory-backed share this account gave (works across all projects and offline machines).
typealias LaneShareGivenDirectoryEntry = LaneShareGivenEntry

// MARK: - Validation Patterns

enum LaneShareValidation {
  /// Grant id: `ls_` followed by 32 lowercase hex characters.
  static func isValidGrantId(_ value: String) -> Bool {
    let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
    guard trimmed.count == 35, trimmed.hasPrefix("ls_") else { return false }
    return trimmed.dropFirst(3).allSatisfy { ($0 >= "0" && $0 <= "9") || ($0 >= "a" && $0 <= "f") }
  }

  /// Request id: `lr_` followed by 32 lowercase hex characters.
  static func isValidRequestId(_ value: String) -> Bool {
    let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
    guard trimmed.count == 35, trimmed.hasPrefix("lr_") else { return false }
    return trimmed.dropFirst(3).allSatisfy { ($0 >= "0" && $0 <= "9") || ($0 >= "a" && $0 <= "f") }
  }

  /// Share link token: knock link `lk_` + 32 hex, or one-time link `lo_` + 43 base64url chars.
  static func isValidLinkToken(_ value: String) -> Bool {
    let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
    if trimmed.count == 35, trimmed.hasPrefix("lk_") {
      return trimmed.dropFirst(3).allSatisfy { ($0 >= "0" && $0 <= "9") || ($0 >= "a" && $0 <= "f") }
    }
    if trimmed.count == 46, trimmed.hasPrefix("lo_") {
      return trimmed.dropFirst(3).allSatisfy(isBase64UrlChar)
    }
    return false
  }

  /// Connection ticket or RFC 7638 JWK thumbprint: 43 base64url characters.
  static func isValidTicketOrThumbprint(_ value: String) -> Bool {
    let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
    return trimmed.count == 43 && trimmed.allSatisfy(isBase64UrlChar)
  }

  /// Move id: `lsm_` followed by 32 lowercase hex characters.
  static func isValidMoveId(_ value: String) -> Bool {
    let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
    guard trimmed.count == 36, trimmed.hasPrefix("lsm_") else { return false }
    return trimmed.dropFirst(4).allSatisfy { ($0 >= "0" && $0 <= "9") || ($0 >= "a" && $0 <= "f") }
  }

  /// Directory note limit (`LANE_SHARE_REQUEST_NOTE_MAX`: 280 Unicode code points, 1120 raw UTF-16 units).
  static let maxRequestNoteUTF16 = 280
  static let maxRequestNoteRawUTF16 = 1_120

  /// Truncates `text` to at most `maxUnits` Unicode scalars (and `maxRequestNoteRawUTF16` UTF-16 code units)
  /// without splitting an extended grapheme cluster, matching the account-directory's note sanitizer.
  static func truncateUTF16(_ text: String, maxUnits: Int = maxRequestNoteUTF16) -> String {
    guard text.unicodeScalars.count > maxUnits || text.utf16.count > maxRequestNoteRawUTF16 else { return text }
    var out = ""
    var scalars = 0
    var utf16Units = 0
    for ch in text {
      let chScalars = ch.unicodeScalars.count
      let chUnits = ch.utf16.count
      if scalars + chScalars > maxUnits || utf16Units + chUnits > maxRequestNoteRawUTF16 { break }
      out.append(ch)
      scalars += chScalars
      utf16Units += chUnits
    }
    return out
  }

  private static func isBase64UrlChar(_ ch: Character) -> Bool {
    (ch >= "A" && ch <= "Z") || (ch >= "a" && ch <= "z") || (ch >= "0" && ch <= "9") || ch == "-" || ch == "_"
  }
}

// MARK: - Directory Models (Received, Outgoing Requests, Links, Wake, Connect)

/// One share another account gave this account (`GET /lane-shares/received`).
struct LaneShareReceivedEntry: Decodable, Equatable, Identifiable, Sendable {
  var grantId: String
  /// `pending`, `active`, `revoked`, `left`, `expired`, `ended`.
  var state: String
  var laneId: String
  var repoKey: String?
  var projectLabel: String?
  var laneLabel: String?
  var preset: String?
  var risk: LaneShareRiskLevel?
  var giverLabel: String?
  var receiverEmail: String?
  var endsAt: Double?
  var inviteExpiresAt: Double?
  var createdAt: Double?
  var acceptedAt: Double?

  var id: String { grantId }

  var isPending: Bool { state == "pending" }
  var isActive: Bool { state == "active" }
  var isLive: Bool { state == "pending" || state == "active" }

  func inviteExpired(now: Date = Date()) -> Bool {
    state == "expired" || (state == "pending" && (inviteExpiresAt.map { $0 <= now.timeIntervalSince1970 * 1000 } ?? false))
  }

  var ownerDisplayName: String {
    if let label = giverLabel?.trimmingCharacters(in: .whitespacesAndNewlines), !label.isEmpty { return label }
    return "Someone"
  }

  var laneDisplayName: String {
    if let label = laneLabel?.trimmingCharacters(in: .whitespacesAndNewlines), !label.isEmpty { return label }
    return "Shared lane"
  }

  var role: LaneShareRole? { LaneShareRole(preset: preset) }

  var accessTitle: String {
    LaneSharePreset(rawValue: preset ?? "")?.title ?? "Custom"
  }

  var monogramSeed: String {
    (giverLabel ?? grantId).lowercased()
  }

  init(
    grantId: String,
    state: String,
    laneId: String,
    repoKey: String? = nil,
    projectLabel: String? = nil,
    laneLabel: String? = nil,
    preset: String? = nil,
    risk: LaneShareRiskLevel? = nil,
    giverLabel: String? = nil,
    receiverEmail: String? = nil,
    endsAt: Double? = nil,
    inviteExpiresAt: Double? = nil,
    createdAt: Double? = nil,
    acceptedAt: Double? = nil
  ) {
    self.grantId = grantId
    self.state = state
    self.laneId = laneId
    self.repoKey = repoKey
    self.projectLabel = projectLabel
    self.laneLabel = laneLabel
    self.preset = preset
    self.risk = risk
    self.giverLabel = giverLabel
    self.receiverEmail = receiverEmail
    self.endsAt = endsAt
    self.inviteExpiresAt = inviteExpiresAt
    self.createdAt = createdAt
    self.acceptedAt = acceptedAt
  }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: LaneShareKey.self)
    func str(_ key: String) -> String? {
      guard let raw = (try? c.decodeIfPresent(String.self, forKey: LaneShareKey(key))).flatMap({ $0 }),
            !raw.isEmpty else { return nil }
      return raw
    }
    func num(_ key: String) -> Double? {
      guard let value = (try? c.decodeIfPresent(Double.self, forKey: LaneShareKey(key))).flatMap({ $0 }),
            value.isFinite else { return nil }
      return value
    }
    guard let id = str("id") ?? str("grantId"), LaneShareValidation.isValidGrantId(id) else {
      throw DecodingError.dataCorrupted(.init(codingPath: decoder.codingPath, debugDescription: "Invalid grant id."))
    }
    grantId = id
    state = str("state") ?? "unknown"
    laneId = str("laneId") ?? ""
    repoKey = str("repoKey")
    projectLabel = str("projectLabel")
    laneLabel = str("laneLabel")
    preset = str("preset")
    risk = str("risk").flatMap(LaneShareRiskLevel.init(rawValue:))
    giverLabel = str("giverLabel")
    receiverEmail = str("receiverEmail")
    endsAt = num("endsAt")
    inviteExpiresAt = num("inviteExpiresAt")
    createdAt = num("createdAt")
    acceptedAt = num("acceptedAt")
  }
}

struct LaneShareReceivedResult: Equatable, Sendable {
  var shares: [LaneShareReceivedEntry]
  var pendingInvitesUnavailable: Bool

  init(shares: [LaneShareReceivedEntry] = [], pendingInvitesUnavailable: Bool = false) {
    self.shares = shares
    self.pendingInvitesUnavailable = pendingInvitesUnavailable
  }
}

/// The guest's own outgoing request (`GET /lane-shares/requests?mine=1`, `LaneShareRequestView`).
struct LaneShareOutgoingRequest: Decodable, Equatable, Identifiable, Sendable {
  var id: String
  /// `join`, `upgrade`, or `wake`.
  var kind: String
  /// `pending`, `approved`, `denied`, `withdrawn`, or `expired`.
  var state: String
  var laneId: String
  var repoKey: String?
  var projectLabel: String?
  var laneLabel: String?
  var giverLabel: String?
  var grantId: String?
  var linkId: String?
  var wantedPreset: String?
  var createdAt: Double?
  var decidedAt: Double?
  var resultGrantId: String?

  var isPending: Bool { state == "pending" }
  var isApproved: Bool { state == "approved" }
  var wantedRole: LaneShareRole? { LaneShareRole(preset: wantedPreset) }

  var ownerDisplayName: String {
    if let label = giverLabel?.trimmingCharacters(in: .whitespacesAndNewlines), !label.isEmpty { return label }
    return "The owner"
  }

  var laneDisplayName: String {
    if let label = laneLabel?.trimmingCharacters(in: .whitespacesAndNewlines), !label.isEmpty { return label }
    return "Shared lane"
  }

  init(
    id: String,
    kind: String = "join",
    state: String = "pending",
    laneId: String = "",
    repoKey: String? = nil,
    projectLabel: String? = nil,
    laneLabel: String? = nil,
    giverLabel: String? = nil,
    grantId: String? = nil,
    linkId: String? = nil,
    wantedPreset: String? = nil,
    createdAt: Double? = nil,
    decidedAt: Double? = nil,
    resultGrantId: String? = nil
  ) {
    self.id = id
    self.kind = kind
    self.state = state
    self.laneId = laneId
    self.repoKey = repoKey
    self.projectLabel = projectLabel
    self.laneLabel = laneLabel
    self.giverLabel = giverLabel
    self.grantId = grantId
    self.linkId = linkId
    self.wantedPreset = wantedPreset
    self.createdAt = createdAt
    self.decidedAt = decidedAt
    self.resultGrantId = resultGrantId
  }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: LaneShareKey.self)
    func str(_ key: String) -> String? {
      guard let raw = (try? c.decodeIfPresent(String.self, forKey: LaneShareKey(key))).flatMap({ $0 }),
            !raw.isEmpty else { return nil }
      return raw
    }
    func num(_ key: String) -> Double? {
      guard let value = (try? c.decodeIfPresent(Double.self, forKey: LaneShareKey(key))).flatMap({ $0 }),
            value.isFinite else { return nil }
      return value
    }
    guard let id = str("id"), LaneShareValidation.isValidRequestId(id) else {
      throw DecodingError.dataCorrupted(.init(codingPath: decoder.codingPath, debugDescription: "Invalid request id."))
    }
    self.id = id
    kind = str("kind") ?? "join"
    state = str("state") ?? "pending"
    laneId = str("laneId") ?? ""
    repoKey = str("repoKey")
    projectLabel = str("projectLabel")
    laneLabel = str("laneLabel")
    giverLabel = str("giverLabel")
    grantId = str("grantId").flatMap { LaneShareValidation.isValidGrantId($0) ? $0 : nil }
    linkId = str("linkId")
    wantedPreset = str("wantedPreset")
    createdAt = num("createdAt")
    decidedAt = num("decidedAt")
    resultGrantId = str("resultGrantId").flatMap { LaneShareValidation.isValidGrantId($0) ? $0 : nil }
  }
}

enum LaneShareOpenRole: String, Equatable, Sendable {
  case giver
  case receiver
  case invitee
  case none
}

struct LaneShareOpenResult: Equatable, Sendable {
  var role: LaneShareOpenRole
  var grant: LaneShareReceivedEntry?
}

/// Answer to visiting a share link (`GET /lane-shares/links/:token`, `LaneShareLinkVisitResponse`).
struct LaneShareLinkVisit: Decodable, Equatable, Sendable {
  /// `knock` or `once`.
  var kind: String
  /// `open`, `used`, `expired`, or `revoked`.
  var state: String
  var isOwner: Bool
  var giverLabel: String?
  var projectLabel: String?
  var laneLabel: String?
  var preset: String?
  var request: LaneShareOutgoingRequest?
  var grantId: String?
  /// Populated ONLY when `isOwner == true`, so the owner's own tap opens their lane.
  var ownerLaneId: String?
  /// Populated ONLY when `isOwner == true`.
  var ownerMachineKey: String?

  var role: LaneShareRole? { LaneShareRole(preset: preset) }

  init(
    kind: String,
    state: String,
    isOwner: Bool = false,
    giverLabel: String? = nil,
    projectLabel: String? = nil,
    laneLabel: String? = nil,
    preset: String? = nil,
    request: LaneShareOutgoingRequest? = nil,
    grantId: String? = nil,
    ownerLaneId: String? = nil,
    ownerMachineKey: String? = nil
  ) {
    self.kind = kind
    self.state = state
    self.isOwner = isOwner
    self.giverLabel = giverLabel
    self.projectLabel = projectLabel
    self.laneLabel = laneLabel
    self.preset = preset
    self.request = request
    self.grantId = grantId
    self.ownerLaneId = isOwner ? ownerLaneId : nil
    self.ownerMachineKey = isOwner ? ownerMachineKey : nil
  }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: LaneShareKey.self)
    func str(_ key: String) -> String? {
      guard let raw = (try? c.decodeIfPresent(String.self, forKey: LaneShareKey(key))).flatMap({ $0 }),
            !raw.isEmpty else { return nil }
      return raw
    }
    guard let kind = str("kind"), kind == "knock" || kind == "once" else {
      throw DecodingError.dataCorrupted(.init(codingPath: decoder.codingPath, debugDescription: "Invalid share link kind."))
    }
    self.kind = kind
    state = str("state") ?? "expired"
    let owner = (try? c.decodeIfPresent(Bool.self, forKey: LaneShareKey("isOwner"))) == true
    isOwner = owner
    giverLabel = str("giverLabel")
    projectLabel = str("projectLabel")
    laneLabel = str("laneLabel")
    preset = str("preset")
    request = (try? c.decodeIfPresent(LaneShareOutgoingRequest.self, forKey: LaneShareKey("request"))).flatMap { $0 }
    grantId = str("grantId").flatMap { LaneShareValidation.isValidGrantId($0) ? $0 : nil }
    ownerLaneId = owner ? str("ownerLaneId") : nil
    ownerMachineKey = owner ? str("ownerMachineKey") : nil
  }
}

enum LaneShareJoinLinkResult: Equatable, Sendable {
  case requested(LaneShareOutgoingRequest)
  case joined(LaneShareReceivedEntry)
  case alreadyShared(grantId: String)
}

enum LaneShareWakeOutcome: String, Equatable, Sendable {
  case woken
  case awake
  case asked
  case notCloud = "not_cloud"
  case refused
}

struct LaneShareWakeResponse: Equatable, Sendable {
  var outcome: LaneShareWakeOutcome
  var message: String
  var request: LaneShareOutgoingRequest?
  var minutesLeftToday: Int?
}

/// One-time connection ticket returned by `POST /lane-shares/:grantId/connect`.
/// Never persisted or logged.
struct LaneShareConnectTicket: Equatable, Sendable {
  var grantId: String
  var laneId: String
  var repoKey: String?
  var relayUrl: String?
  var hostOnline: Bool
  var ticket: String?
  var ticketExpiresAt: Double?
}

/// Typed error for account-directory lane-sharing calls.
struct LaneShareGuestDirectoryError: Error, LocalizedError, Equatable, Sendable {
  let code: String
  let message: String
  let directoryCode: String?

  var errorDescription: String? { message }

  init(code: String, message: String, directoryCode: String? = nil) {
    self.code = code
    self.message = message
    self.directoryCode = directoryCode
  }
}

// MARK: - Live Guest State (`laneShare.getGuestState`)

struct LaneShareGuestPresence: Decodable, Equatable, Identifiable, Sendable {
  /// `owner` or `guest`.
  var kind: String
  /// Nil when owner hides machines or no trusted name exists.
  var name: String?
  /// True for this guest's own entry.
  var isSelf: Bool

  var id: String { "\(kind)|\(name ?? "")|\(isSelf)" }

  init(kind: String, name: String? = nil, isSelf: Bool = false) {
    self.kind = kind
    self.name = name
    self.isSelf = isSelf
  }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: LaneShareKey.self)
    kind = (try? c.decodeIfPresent(String.self, forKey: LaneShareKey("kind"))).flatMap { $0 } ?? "guest"
    name = (try? c.decodeIfPresent(String.self, forKey: LaneShareKey("name"))).flatMap { $0 }
    isSelf = (try? c.decodeIfPresent(Bool.self, forKey: LaneShareKey("self"))) == true
  }
}

struct LaneShareGuestLimits: Decodable, Equatable, Sendable {
  var messagesPerDay: Int?
  var messagesTotal: Int?
  var messagesLeftToday: Int?
  var messagesLeftTotal: Int?
  /// Epoch ms (host clock).
  var dailyResetAt: Double?

  init(
    messagesPerDay: Int? = nil,
    messagesTotal: Int? = nil,
    messagesLeftToday: Int? = nil,
    messagesLeftTotal: Int? = nil,
    dailyResetAt: Double? = nil
  ) {
    self.messagesPerDay = messagesPerDay
    self.messagesTotal = messagesTotal
    self.messagesLeftToday = messagesLeftToday
    self.messagesLeftTotal = messagesLeftTotal
    self.dailyResetAt = dailyResetAt
  }
}

struct LaneShareGuestLaneInfo: Decodable, Equatable, Sendable {
  var name: String
  var branch: String
}

struct LaneShareGuestMachineInfo: Decodable, Equatable, Sendable {
  var name: String
  var platform: String
}

// MARK: - Move-Chat Handoff Models (`shared/laneShareMove.ts`)

enum LaneShareMoveDirection: String, Decodable, Equatable, Sendable {
  case toGuest = "to_guest"
  case toOwner = "to_owner"
}

enum LaneShareMoveStage: String, Decodable, Equatable, Sendable {
  case offered
  case accepted
  case packing
  case ready
  case landing
  case done
  case declined
  case expired
  case cancelled
  case failed

  var isFinal: Bool {
    switch self {
    case .done, .declined, .expired, .cancelled, .failed: return true
    default: return false
    }
  }
}

struct LaneShareMoveBundleSummary: Decodable, Equatable, Sendable {
  var bytes: Int
  var sha256: String
  var chunkCount: Int
}

struct LaneShareMoveOutcomeResult: Decodable, Equatable, Sendable {
  var laneName: String?
  var shareBackGrantId: String?
  var note: String?
}

struct LaneShareMoveView: Decodable, Equatable, Identifiable, Sendable {
  var moveId: String
  var grantId: String
  var laneId: String
  var direction: LaneShareMoveDirection
  var stage: LaneShareMoveStage
  var starterName: String?
  var sessionId: String?
  var chatTitle: String?
  var laneName: String?
  var branchName: String?
  var expiresAt: Double
  var bundle: LaneShareMoveBundleSummary?
  var rights: LaneShareRights?
  var shareBackEmail: String?
  var modelHint: String?
  var error: String?
  var result: LaneShareMoveOutcomeResult?
  var received: Int?

  var id: String { moveId }

  init(
    moveId: String,
    grantId: String,
    laneId: String,
    direction: LaneShareMoveDirection,
    stage: LaneShareMoveStage,
    starterName: String? = nil,
    sessionId: String? = nil,
    chatTitle: String? = nil,
    laneName: String? = nil,
    branchName: String? = nil,
    expiresAt: Double = 0,
    bundle: LaneShareMoveBundleSummary? = nil,
    rights: LaneShareRights? = nil,
    shareBackEmail: String? = nil,
    modelHint: String? = nil,
    error: String? = nil,
    result: LaneShareMoveOutcomeResult? = nil,
    received: Int? = nil
  ) {
    self.moveId = moveId
    self.grantId = grantId
    self.laneId = laneId
    self.direction = direction
    self.stage = stage
    self.starterName = starterName
    self.sessionId = sessionId
    self.chatTitle = chatTitle
    self.laneName = laneName
    self.branchName = branchName
    self.expiresAt = expiresAt
    self.bundle = bundle
    self.rights = rights
    self.shareBackEmail = shareBackEmail
    self.modelHint = modelHint
    self.error = error
    self.result = result
    self.received = received
  }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: LaneShareKey.self)
    func str(_ key: String) -> String? {
      (try? c.decodeIfPresent(String.self, forKey: LaneShareKey(key))).flatMap { $0 }
    }
    guard let moveId = str("moveId"), !moveId.isEmpty else {
      throw DecodingError.dataCorrupted(.init(codingPath: decoder.codingPath, debugDescription: "Move needs moveId."))
    }
    self.moveId = moveId
    grantId = str("grantId") ?? ""
    laneId = str("laneId") ?? ""
    direction = (try? c.decode(LaneShareMoveDirection.self, forKey: LaneShareKey("direction"))) ?? .toGuest
    stage = (try? c.decode(LaneShareMoveStage.self, forKey: LaneShareKey("stage"))) ?? .failed
    starterName = str("starterName")
    sessionId = str("sessionId")
    chatTitle = str("chatTitle")
    laneName = str("laneName")
    branchName = str("branchName")
    expiresAt = (try? c.decodeIfPresent(Double.self, forKey: LaneShareKey("expiresAt"))).flatMap { $0 } ?? 0
    bundle = (try? c.decodeIfPresent(LaneShareMoveBundleSummary.self, forKey: LaneShareKey("bundle"))).flatMap { $0 }
    rights = (try? c.decodeIfPresent(LaneShareRights.self, forKey: LaneShareKey("rights"))).flatMap { $0 }
    shareBackEmail = str("shareBackEmail")
    modelHint = str("modelHint")
    error = str("error")
    result = (try? c.decodeIfPresent(LaneShareMoveOutcomeResult.self, forKey: LaneShareKey("result"))).flatMap { $0 }
    received = (try? c.decodeIfPresent(Int.self, forKey: LaneShareKey("received"))).flatMap { $0 }
  }
}

struct LaneShareGuestMoveProgress: Equatable, Sendable {
  var label: String
  var done: Int?
  var total: Int?
}

struct LaneShareGuestMoveDestination: Identifiable, Equatable {
  let machine: ProjectCopyMachine
  var projectName: String
  var supportsMoveReceive: Bool
  var supportsMovePack: Bool

  var id: String { "\(machine.id)|\(machine.projectId ?? "")" }
  var name: String { machine.name }
}

/// Live rights, limits, presence, and move state answered by `laneShare.getGuestState`.
struct LaneShareGuestState: Decodable, Equatable, Sendable {
  var grantId: String
  var laneId: String
  /// `active` or `paused`.
  var state: String
  var lane: LaneShareGuestLaneInfo?
  var endsAt: Double?
  var rights: LaneShareRights
  var models: [String]
  var limits: LaneShareGuestLimits
  var machine: LaneShareGuestMachineInfo?
  var cliTyping: LaneShareCliTyping?
  var present: [LaneShareGuestPresence]
  var move: LaneShareMoveView?

  /// Effective CLI typing capability (`laneShareGuestCliTyping`).
  var effectiveCliTyping: LaneShareCliTyping {
    if let cliTyping { return cliTyping }
    if machine?.platform == "windows" {
      return LaneShareCliTyping(available: false, reason: "windows_host")
    }
    return LaneShareCliTyping(available: true, reason: nil)
  }

  /// Whether the owner is currently present on the lane.
  var ownerPresent: Bool {
    present.contains { $0.kind == "owner" }
  }

  /// Whether this guest may move chats (`laneShareMayMove`).
  var mayMove: Bool {
    rights.speak.send && rights.run.startChats
  }

  init(
    grantId: String,
    laneId: String,
    state: String = "active",
    lane: LaneShareGuestLaneInfo? = nil,
    endsAt: Double? = nil,
    rights: LaneShareRights = LaneShareRights(),
    models: [String] = [],
    limits: LaneShareGuestLimits = LaneShareGuestLimits(),
    machine: LaneShareGuestMachineInfo? = nil,
    cliTyping: LaneShareCliTyping? = nil,
    present: [LaneShareGuestPresence] = [],
    move: LaneShareMoveView? = nil
  ) {
    self.grantId = grantId
    self.laneId = laneId
    self.state = state
    self.lane = lane
    self.endsAt = endsAt
    self.rights = rights
    self.models = models
    self.limits = limits
    self.machine = machine
    self.cliTyping = cliTyping
    self.present = present
    self.move = move
  }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: LaneShareKey.self)
    func str(_ key: String) -> String? {
      (try? c.decodeIfPresent(String.self, forKey: LaneShareKey(key))).flatMap { $0 }
    }
    guard let grantId = str("grantId"), !grantId.isEmpty,
          let laneId = str("laneId"), !laneId.isEmpty else {
      throw DecodingError.dataCorrupted(.init(codingPath: decoder.codingPath, debugDescription: "Guest state needs grantId and laneId."))
    }
    self.grantId = grantId
    self.laneId = laneId
    state = str("state") ?? "active"
    lane = (try? c.decodeIfPresent(LaneShareGuestLaneInfo.self, forKey: LaneShareKey("lane"))).flatMap { $0 }
    endsAt = (try? c.decodeIfPresent(Double.self, forKey: LaneShareKey("endsAt"))).flatMap { $0 }
    rights = (try? c.decodeIfPresent(LaneShareRights.self, forKey: LaneShareKey("rights"))).flatMap { $0 } ?? LaneShareRights()
    models = (try? c.decodeIfPresent([String].self, forKey: LaneShareKey("models"))).flatMap { $0 } ?? []
    limits = (try? c.decodeIfPresent(LaneShareGuestLimits.self, forKey: LaneShareKey("limits"))).flatMap { $0 } ?? LaneShareGuestLimits()
    machine = (try? c.decodeIfPresent(LaneShareGuestMachineInfo.self, forKey: LaneShareKey("machine"))).flatMap { $0 }
    cliTyping = (try? c.decodeIfPresent(LaneShareCliTyping.self, forKey: LaneShareKey("cliTyping"))).flatMap { $0 }
    present = ((try? c.decodeIfPresent([LossyLaneShareItem<LaneShareGuestPresence>].self, forKey: LaneShareKey("present"))).flatMap { $0 } ?? []).compactMap(\.value)
    move = (try? c.decodeIfPresent(LaneShareMoveView.self, forKey: LaneShareKey("move"))).flatMap { $0 }
  }
}

private struct LossyLaneShareItem<T: Decodable>: Decodable {
  let value: T?
  init(from decoder: Decoder) throws { value = try? T(from: decoder) }
}

// MARK: - Guest Sessions & Connection State

enum LaneShareGuestSessionKind: String, Equatable, Sendable {
  case chat
  case subagent
  case cli
  case shell
}

struct LaneShareGuestSession: Equatable, Identifiable, Sendable {
  var sessionId: String
  var laneId: String
  var kind: LaneShareGuestSessionKind
  var title: String
  var status: String
  /// Chat turn currently running, or CLI session running.
  var active: Bool
  var toolType: String?
  var parentSessionId: String?
  var startedAt: String?
  var modelId: String?
  var permissionMode: String?

  var id: String { sessionId }

  /// Plain-English status label matching `laneShareGuestStatusLabel`.
  var statusLabel: String {
    if status == "failed" { return "Failed" }
    if kind == .chat || kind == .subagent { return active ? "Working" : "Idle" }
    return (status == "running" || status == "detached") ? "Running" : "Ended"
  }
}

enum LaneShareGuestStopReason: String, Equatable, Sendable {
  case ended
  case notForAccount = "not_for_account"
  case signedOut = "signed_out"
  case paused
  case refused
  case oldHost = "old_host"
  case accessChanged = "access_changed"
  case untrustedRelay = "untrusted_relay"
  case closed
}

enum LaneShareGuestConnectionState: Equatable, Sendable {
  case idle
  case connecting(attempt: Int)
  case connected(hostName: String?, hostPlatform: String?, selfUserId: String?)
  case retrying(attempt: Int, retryAt: Date, message: String)
  case hostOffline(retryAt: Date, message: String)
  case stopped(reason: LaneShareGuestStopReason, message: String)

  var isConnected: Bool {
    if case .connected = self { return true }
    return false
  }
}

/// UI-friendly flattened phase for `LaneShareGuestScreen`.
enum LaneShareGuestConnectionPhase: Equatable, Sendable {
  case idle
  case connecting
  case live
  case hostAsleep
  case paused
  case revoked
  case error(String)
}

struct LaneShareGuestProblem: Equatable, Sendable {
  var code: String?
  var message: String
}

struct LaneShareGuestChatSnapshot: Equatable {
  var sessionId: String
  var events: [AgentChatEventEnvelope]
  var turnActive: Bool?
  var truncated: Bool
  var threadComments: [ChatThreadComment]? = nil
}

enum LaneShareGuestTerminalEvent: Equatable, Sendable {
  case snapshot(sessionId: String, transcript: String, delta: Bool)
  case data(sessionId: String, data: String)
  case exit(sessionId: String, exitCode: Int?)
}

/// Pending approval / question card in a shared chat (`chat.listPendingInputs`).
struct LaneShareGuestPendingInput: Decodable, Equatable, Identifiable, Sendable {
  struct ApprovalChoice: Decodable, Equatable, Sendable {
    let label: String
    let value: String
    let decision: String
  }

  struct Option: Decodable, Equatable, Identifiable, Sendable {
    var label: String
    var value: String
    var description: String?
    var id: String { "\(value)|\(label)" }
    init(label: String, value: String? = nil, description: String? = nil) {
      self.label = label; self.value = value ?? label; self.description = description
    }
    init(from decoder: Decoder) throws {
      let c = try decoder.container(keyedBy: LaneShareKey.self)
      let label = (try? c.decodeIfPresent(String.self, forKey: LaneShareKey("label"))).flatMap { $0 } ?? ""
      guard !label.isEmpty else { throw DecodingError.dataCorrupted(.init(codingPath: decoder.codingPath, debugDescription: "Option needs label.")) }
      self.label = label
      let raw = (try? c.decodeIfPresent(String.self, forKey: LaneShareKey("value"))).flatMap { $0 }
      value = (raw?.isEmpty == false ? raw : nil) ?? label
      description = (try? c.decodeIfPresent(String.self, forKey: LaneShareKey("description"))).flatMap { $0 }
    }
  }

  struct Question: Decodable, Equatable, Identifiable, Sendable {
    var id: String
    var header: String?
    var prompt: String
    var options: [Option]
    var multiSelect: Bool
    var allowsFreeform: Bool?
    init(id: String, header: String? = nil, prompt: String, options: [Option] = [], multiSelect: Bool = false, allowsFreeform: Bool = true) {
      self.id = id; self.header = header; self.prompt = prompt; self.options = options; self.multiSelect = multiSelect; self.allowsFreeform = allowsFreeform
    }
    init(from decoder: Decoder) throws {
      let c = try decoder.container(keyedBy: LaneShareKey.self)
      func str(_ k: String) -> String? { (try? c.decodeIfPresent(String.self, forKey: LaneShareKey(k))).flatMap { $0 } }
      guard let id = str("id"), !id.isEmpty else { throw DecodingError.dataCorrupted(.init(codingPath: decoder.codingPath, debugDescription: "Question needs id.")) }
      self.id = id; header = str("header"); prompt = str("question") ?? str("prompt") ?? ""
      options = try c.decodeIfPresent([Option].self, forKey: LaneShareKey("options")) ?? []
      multiSelect = (try? c.decodeIfPresent(Bool.self, forKey: LaneShareKey("multiSelect"))) == true
      allowsFreeform = try c.decodeIfPresent(Bool.self, forKey: LaneShareKey("allowsFreeform"))
    }
  }

  var id: String
  var kind: String
  var title: String?
  var message: String?
  var toolName: String?
  var ownerOnly: Bool
  var questions: [Question]
  var allowsFreeform = true
  var allowsGenericApprove = true
  var needsOwnerToApprove = false
  var oneTimeChoices: [ApprovalChoice] = []
  var choiceQuestionId = "decision"

  var isQuestion: Bool { kind == "question" || kind == "structured_question" }
  var isApproval: Bool { kind == "approval" || kind == "permissions" || kind == "plan_approval" }

  func acceptsText(for question: Question) -> Bool {
    question.options.isEmpty || (question.allowsFreeform ?? allowsFreeform)
  }

  init(id: String, kind: String, title: String? = nil, message: String? = nil, toolName: String? = nil, ownerOnly: Bool = false, questions: [Question] = []) {
    self.id = id; self.kind = kind; self.title = title; self.message = message; self.toolName = toolName; self.ownerOnly = ownerOnly; self.questions = questions
  }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: LaneShareKey.self)
    func str(_ k: String) -> String? { (try? c.decodeIfPresent(String.self, forKey: LaneShareKey(k))).flatMap { $0 } }
    guard let id = str("id") ?? str("itemId") ?? str("requestId"), !id.isEmpty else {
      throw DecodingError.dataCorrupted(.init(codingPath: decoder.codingPath, debugDescription: "Pending input needs id."))
    }
    self.id = id; kind = str("kind") ?? ""; title = str("title")
    message = str("message") ?? str("prompt") ?? str("description"); toolName = str("toolName")
    let metadata = try? c.nestedContainer(keyedBy: LaneShareKey.self, forKey: LaneShareKey("providerMetadata"))
    let restricted = try metadata?.decodeIfPresent(Bool.self, forKey: LaneShareKey("laneShareOwnerOnly"))
    ownerOnly = try c.decodeIfPresent(Bool.self, forKey: LaneShareKey("ownerOnly")) == true || restricted == true
    // Older hosts, plans and links keep their existing controls. Only the
    // owner can save a grant, but guests can pick named one-time actions.
    if kind == "approval" || kind == "permissions",
       let card = try? metadata?.nestedContainer(keyedBy: LaneShareKey.self, forKey: LaneShareKey("agentCard")),
       let body = try? card.nestedContainer(keyedBy: LaneShareKey.self, forKey: LaneShareKey("body")),
       (try? body.decode(String.self, forKey: LaneShareKey("kind"))) == "approve" {
      allowsGenericApprove = (try? body.decode(Bool.self, forKey: LaneShareKey("allow"))) != false
      let choices = (try? body.decode([ApprovalChoice].self, forKey: LaneShareKey("choices"))) ?? []
      oneTimeChoices = choices.filter { $0.decision == "accept" && !$0.label.isEmpty && !$0.value.isEmpty }
      needsOwnerToApprove = !allowsGenericApprove && oneTimeChoices.isEmpty
        && choices.contains { $0.decision == "accept_for_session" }
      if let key = try? body.decode(String.self, forKey: LaneShareKey("choiceQuestionId")), !key.isEmpty {
        choiceQuestionId = key
      }
    }
    allowsFreeform = try c.decodeIfPresent(Bool.self, forKey: LaneShareKey("allowsFreeform")) ?? true
    // A partially decoded form must never turn into a shorter form or a plain reply.
    do {
      questions = try c.decodeIfPresent([Question].self, forKey: LaneShareKey("questions")) ?? []
    } catch {
      questions = []
      if isQuestion { ownerOnly = true }
    }
  }
}

/// One search match from guest `file_request` (`searchText`).
struct LaneShareGuestFileSearchMatch: Decodable, Equatable, Identifiable, Sendable {
  var path: String
  var line: Int
  var preview: String

  var id: String { "\(path):\(line):\(preview.prefix(32))" }

  init(path: String, line: Int, preview: String) {
    self.path = path
    self.line = line
    self.preview = preview
  }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: LaneShareKey.self)
    path = (try? c.decodeIfPresent(String.self, forKey: LaneShareKey("path"))).flatMap { $0 } ?? ""
    line = (try? c.decodeIfPresent(Int.self, forKey: LaneShareKey("line"))).flatMap { $0 }
      ?? (try? c.decodeIfPresent(Int.self, forKey: LaneShareKey("lineNumber"))).flatMap { $0 }
      ?? 0
    preview = (try? c.decodeIfPresent(String.self, forKey: LaneShareKey("preview"))).flatMap { $0 }
      ?? (try? c.decodeIfPresent(String.self, forKey: LaneShareKey("text"))).flatMap { $0 }
      ?? (try? c.decodeIfPresent(String.self, forKey: LaneShareKey("lineText"))).flatMap { $0 }
      ?? ""
  }
}

/// One quick-open match from guest `file_request` (`quickOpen`).
struct LaneShareGuestQuickOpenEntry: Decodable, Equatable, Identifiable, Sendable {
  var path: String
  var name: String

  var id: String { path }

  init(path: String, name: String) {
    self.path = path
    self.name = name
  }

  init(from decoder: Decoder) throws {
    if let single = try? decoder.singleValueContainer().decode(String.self) {
      path = single
      name = (single as NSString).lastPathComponent
      return
    }
    let c = try decoder.container(keyedBy: LaneShareKey.self)
    path = (try? c.decodeIfPresent(String.self, forKey: LaneShareKey("path"))).flatMap { $0 } ?? ""
    name = (try? c.decodeIfPresent(String.self, forKey: LaneShareKey("name"))).flatMap { $0 }
      ?? (path as NSString).lastPathComponent
  }
}

/// In-app banner surfaced when one of the user's outgoing knock requests is approved.
struct LaneShareGuestApprovalBanner: Equatable, Identifiable, Sendable {
  var grantId: String
  var laneLabel: String
  var giverLabel: String
  var requestId: String?

  var id: String { grantId }
}

/// Maps a guest or directory error code to plain-English copy (`laneShareGuestProblem`).
func laneShareGuestProblemFromError(_ error: Error) -> LaneShareGuestProblem {
  if let dirError = error as? LaneShareGuestDirectoryError {
    return laneShareGuestProblem(code: dirError.code, fallbackMessage: dirError.message)
  }
  let nsError = error as NSError
  let code = nsError.userInfo["ADEErrorCode"] as? String
  let message = nsError.localizedDescription
  return laneShareGuestProblem(code: code, fallbackMessage: message)
}

func laneShareGuestProblem(code: String?, fallbackMessage: String) -> LaneShareGuestProblem {
  if code == "signed_out" || code == "unauthorized" {
    return LaneShareGuestProblem(code: "signed_out", message: "Sign in to your \(Brand.name) account to open shared lanes.")
  }
  if let code, let text = laneShareErrorText(code: code) {
    return LaneShareGuestProblem(code: code, message: text)
  }
  if code == "link_not_found" {
    return LaneShareGuestProblem(
      code: "link_not_found",
      message: "This share link is closed or no longer exists."
    )
  }
  if code == "request_not_found" {
    let clean = fallbackMessage.trimmingCharacters(in: .whitespacesAndNewlines)
    return LaneShareGuestProblem(
      code: "request_not_found",
      message: clean.isEmpty ? "This request is no longer active." : clean
    )
  }
  if code == "not_found" {
    return LaneShareGuestProblem(
      code: "not_found",
      message: "This share is not for this account. If the invite went to another email address, sign in with that account."
    )
  }
  if code == "self_invite" {
    return LaneShareGuestProblem(code: "self_invite", message: "This is your own share. Open it from Shared by me.")
  }
  let clean = fallbackMessage.trimmingCharacters(in: .whitespacesAndNewlines)
  return LaneShareGuestProblem(code: code, message: clean.isEmpty ? "Something went wrong with this shared lane." : clean)
}
