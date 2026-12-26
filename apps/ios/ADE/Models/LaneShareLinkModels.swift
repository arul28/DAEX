import Foundation

// The Share sheet's roles, links and requests (`laneShare.links`,
// `laneShare.listRequests`), beside the rights and lists in
// `LaneShareModels.swift`. Shapes mirror `apps/desktop/src/shared/types/laneShare.ts`.

// MARK: - Roles, links and requests (the Share sheet)

/// The three roles the Share sheet offers, each a preset underneath.
enum LaneShareRole: String, CaseIterable, Identifiable {
  case view, feedback, collaborate
  var id: String { rawValue }

  var preset: LaneSharePreset {
    switch self {
    case .view: return .watch
    case .feedback: return .suggest
    case .collaborate: return .collaborate
    }
  }

  var title: String { preset.title }

  var hint: String {
    switch self {
    case .view: return "Watch chats and terminals. Read-only."
    case .feedback: return "Comment and draft messages."
    case .collaborate: return "Run agent turns and start chats."
    }
  }

  /// The role a preset reads as. Comment and custom rights read as nil (shown as they are).
  init?(preset: String?) {
    switch preset {
    case "watch": self = .view
    case "suggest": self = .feedback
    case "collaborate": self = .collaborate
    default: return nil
    }
  }
}

/// `LaneShareLinkView`: a lane's knock link (anyone signed in asks; the owner
/// approves) or a one-time link (the first account to open it gets in).
struct LaneShareLink: Decodable, Equatable, Identifiable {
  var id: String
  /// `knock` or `once`.
  var kind: String
  var preset: String?
  var expiresAt: Double?
  var createdAt: Double?
  /// The knock link's address; a one-time link's is shown only when it is made.
  var url: String?

  init(id: String, kind: String, preset: String? = nil, expiresAt: Double? = nil, createdAt: Double? = nil, url: String? = nil) {
    self.id = id
    self.kind = kind
    self.preset = preset
    self.expiresAt = expiresAt
    self.createdAt = createdAt
    self.url = url
  }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: LaneShareKey.self)
    guard let id = (try? c.decodeIfPresent(String.self, forKey: LaneShareKey("id"))).flatMap({ $0 }), !id.isEmpty else {
      throw DecodingError.dataCorrupted(.init(codingPath: decoder.codingPath, debugDescription: "A share link needs an id."))
    }
    self.id = id
    kind = (try? c.decodeIfPresent(String.self, forKey: LaneShareKey("kind"))).flatMap { $0 } ?? "knock"
    preset = (try? c.decodeIfPresent(String.self, forKey: LaneShareKey("preset"))).flatMap { $0 }
    expiresAt = (try? c.decodeIfPresent(Double.self, forKey: LaneShareKey("expiresAt"))).flatMap { $0 }
    createdAt = (try? c.decodeIfPresent(Double.self, forKey: LaneShareKey("createdAt"))).flatMap { $0 }
    url = (try? c.decodeIfPresent(String.self, forKey: LaneShareKey("url"))).flatMap { $0 }
  }
}

/// `lane_share.links`: the knock link (one per lane) and the open one-time links.
struct LaneShareLinks: Decodable, Equatable {
  var knock: LaneShareLink?
  var once: [LaneShareLink]

  init(knock: LaneShareLink? = nil, once: [LaneShareLink] = []) {
    self.knock = knock
    self.once = once
  }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: LaneShareKey.self)
    knock = (try? c.decodeIfPresent(LaneShareLink.self, forKey: LaneShareKey("knock"))).flatMap { $0 }
    once = ((try? c.decodeIfPresent([LaneShareLossyLink].self, forKey: LaneShareKey("once"))).flatMap { $0 } ?? []).compactMap(\.link)
  }
}

private struct LaneShareLossyLink: Decodable {
  var link: LaneShareLink?
  init(from decoder: Decoder) throws { link = try? LaneShareLink(from: decoder) }
}

/// `lane_share.createLink`: the link and the address to copy.
struct LaneShareCreateLinkResult: Decodable {
  var link: LaneShareLink
  var url: String
}

/// `LaneShareGiverRequestView`: someone asks to join (a knock link), for a
/// bigger role, or to wake the lane's cloud computer.
struct LaneShareRequest: Decodable, Equatable, Identifiable {
  var id: String
  /// `join`, `upgrade` or `wake`.
  var kind: String
  var state: String
  var laneId: String
  var laneLabel: String?
  var projectLabel: String?
  var wantedPreset: String?
  var createdAt: Double?
  var requesterLabel: String?
  var requesterEmail: String?
  var requesterGithubLogin: String?
  var note: String?
  /// The computer that holds the lane (present on directory-backed requests).
  var machineKey: String? = nil
  var repoKey: String? = nil
  var grantId: String? = nil
  var linkId: String? = nil
  var giverLabel: String? = nil
  var requesterUserId: String? = nil
  var decidedAt: Double? = nil
  var resultGrantId: String? = nil

  init(
    id: String, kind: String = "join", state: String = "pending", laneId: String, laneLabel: String? = nil,
    projectLabel: String? = nil, wantedPreset: String? = nil, createdAt: Double? = nil, requesterLabel: String? = nil,
    requesterEmail: String? = nil, requesterGithubLogin: String? = nil, note: String? = nil,
    machineKey: String? = nil, repoKey: String? = nil, grantId: String? = nil, linkId: String? = nil,
    giverLabel: String? = nil, requesterUserId: String? = nil, decidedAt: Double? = nil, resultGrantId: String? = nil
  ) {
    self.id = id
    self.kind = kind
    self.state = state
    self.laneId = laneId
    self.laneLabel = laneLabel
    self.projectLabel = projectLabel
    self.wantedPreset = wantedPreset
    self.createdAt = createdAt
    self.requesterLabel = requesterLabel
    self.requesterEmail = requesterEmail
    self.requesterGithubLogin = requesterGithubLogin
    self.note = note
    self.machineKey = machineKey
    self.repoKey = repoKey
    self.grantId = grantId
    self.linkId = linkId
    self.giverLabel = giverLabel
    self.requesterUserId = requesterUserId
    self.decidedAt = decidedAt
    self.resultGrantId = resultGrantId
  }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: LaneShareKey.self)
    func string(_ key: String) -> String? {
      (try? c.decodeIfPresent(String.self, forKey: LaneShareKey(key))).flatMap { $0 }
    }
    guard let id = string("id"), !id.isEmpty else {
      throw DecodingError.dataCorrupted(.init(codingPath: decoder.codingPath, debugDescription: "A request needs an id."))
    }
    self.id = id
    kind = string("kind") ?? "join"
    state = string("state") ?? "pending"
    laneId = string("laneId") ?? ""
    laneLabel = string("laneLabel")
    projectLabel = string("projectLabel")
    wantedPreset = string("wantedPreset")
    createdAt = (try? c.decodeIfPresent(Double.self, forKey: LaneShareKey("createdAt"))).flatMap { $0 }
    requesterLabel = string("requesterLabel")
    requesterEmail = string("requesterEmail")
    requesterGithubLogin = string("requesterGithubLogin")
    note = string("note")
    machineKey = string("machineKey")
    repoKey = string("repoKey")
    grantId = string("grantId")
    linkId = string("linkId")
    giverLabel = string("giverLabel")
    requesterUserId = string("requesterUserId")
    decidedAt = (try? c.decodeIfPresent(Double.self, forKey: LaneShareKey("decidedAt"))).flatMap { $0 }
    resultGrantId = string("resultGrantId")
  }

  /// The name to show: their account name, else their GitHub handle or address.
  var who: String {
    if let label = requesterLabel?.trimmingCharacters(in: .whitespaces), !label.isEmpty { return label }
    if let login = requesterGithubLogin, !login.isEmpty { return "@\(login)" }
    return requesterEmail ?? "Someone"
  }

  /// The seed of their monogram's colour (the same on the computer).
  var monogramSeed: String { (requesterEmail ?? requesterGithubLogin ?? id).lowercased() }

  /// A second line under the name: the address or handle, when the name is not it.
  var handle: String? {
    let other = requesterEmail ?? requesterGithubLogin.map { "@\($0)" }
    return other == who ? nil : other
  }

  var ask: String {
    switch kind {
    case "wake": return "Asks to wake the computer"
    case "upgrade":
      let wanted = "Asks for \(LaneShareRole(preset: wantedPreset)?.title ?? "more access")"
      guard let createdAt else { return wanted }
      return "\(wanted), \(Date(timeIntervalSince1970: createdAt / 1000).formatted(.relative(presentation: .named)))"
    default:
      guard let createdAt else { return "Asks to join" }
      return "Asked \(Date(timeIntervalSince1970: createdAt / 1000).formatted(.relative(presentation: .named)))"
    }
  }
}

/// `lane_share.listRequests`.
struct LaneShareRequestsResult: Decodable {
  var requests: [LaneShareRequest]

  init(requests: [LaneShareRequest]) { self.requests = requests }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: LaneShareKey.self)
    requests = ((try? c.decodeIfPresent([LaneShareLossyRequest].self, forKey: LaneShareKey("requests"))).flatMap { $0 } ?? []).compactMap(\.request)
  }
}

private struct LaneShareLossyRequest: Decodable {
  var request: LaneShareRequest?
  init(from decoder: Decoder) throws { request = try? LaneShareRequest(from: decoder) }
}

/// An identity's initials and a hue drawn from it, the same colour on every
/// screen the person appears (the computer uses the same hash).
struct LaneShareMonogram: Equatable {
  var initials: String
  var hue: Double

  init(name: String, seed: String) {
    let clean = name.hasPrefix("@") ? String(name.dropFirst()) : (name.split(separator: "@").first.map(String.init) ?? name)
    let words = clean.split(whereSeparator: { " ._-".contains($0) })
    let letters = words.count >= 2 ? "\(words[0].prefix(1))\(words[1].prefix(1))" : String(clean.prefix(2))
    initials = letters.isEmpty ? "?" : letters.uppercased()
    var hash: UInt32 = 0x811c9dc5
    for unit in seed.utf16 {
      hash ^= UInt32(unit)
      hash = hash &* 0x01000193
    }
    let slot = Double(hash % 180)
    hue = (slot < 140 ? 190 + slot : 20 + (slot - 140)) / 360
  }
}

extension LaneShareGivenEntry {
  /// The name to show: their account name, else the GitHub handle or the address.
  var displayName: String { guestLabel() }

  /// The address or handle under the name, when the name is not it.
  var displayHandle: String? {
    let other = receiverEmail ?? receiverGithubLogin.map { "@\($0)" }
    return other == displayName ? nil : other
  }

  /// The seed of their monogram's colour (the same on the computer).
  var monogramSeed: String { (receiverEmail ?? receiverGithubLogin ?? grantId).lowercased() }

  /// The role their rights read as, or nil (custom, comment).
  var role: LaneShareRole? {
    // Rights here are the truth (custom ones read as nil); the stored preset only stands in when there are none.
    if let rights { return LaneShareRole(preset: rights.matchingPreset?.rawValue) }
    return LaneShareRole(preset: preset)
  }
}

extension LaneShareRole: Sendable {}
extension LaneShareLink: Sendable {}
extension LaneShareLinks: Sendable {}
extension LaneShareRequest: Sendable {}
extension LaneShareMonogram: Sendable {}
