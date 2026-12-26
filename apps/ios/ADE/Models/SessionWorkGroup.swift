import Foundation

/// A Workstream Group on a chat, as desktop stores it in
/// `terminal_sessions.work_group_json` (`apps/desktop/src/shared/workGroups.ts`).
///
/// Decentralized by design: there is no group table to replicate. Two chats on
/// two machines join the same group by carrying the same id, and a rename or a
/// colour change is written onto every member row.
struct SessionWorkGroup: Codable, Equatable, Hashable, Identifiable {
  var id: String
  var name: String
  var icon: String? = nil
  var color: String? = nil

  /// Icon and colour are normalized; a value this build cannot read becomes
  /// nil, and the group still renders with the default glyph and accent.
  init(id: String, name: String, icon: String? = nil, color: String? = nil) {
    self.id = id
    self.name = name
    self.icon = normalizeWorkGroupIcon(icon)
    self.color = normalizeWorkGroupColor(color)
  }

  init(from decoder: Decoder) throws {
    let container = try decoder.container(keyedBy: CodingKeys.self)
    let rawId = try? container.decodeIfPresent(String.self, forKey: .id)
    let rawName = try? container.decodeIfPresent(String.self, forKey: .name)
    // Never fail the row that carries the group: a malformed or newer shape
    // falls back to a usable identity, and the chat keeps its place in the list.
    let name = normalizeWorkGroupName(rawName ?? nil)
      ?? normalizeWorkGroupId(rawId ?? nil)
      ?? "Group"
    let id = normalizeWorkGroupId(rawId ?? nil) ?? createSessionWorkGroupId(name)
    self.init(
      id: id,
      name: name,
      icon: try? container.decodeIfPresent(String.self, forKey: .icon),
      color: try? container.decodeIfPresent(String.self, forKey: .color)
    )
  }

  /// This copy with another copy's display fields: a rename keeps each row's
  /// own id, as the host's `updateWorkGroup` does.
  func renamed(like group: SessionWorkGroup) -> SessionWorkGroup {
    var renamed = self
    renamed.name = group.name
    renamed.icon = group.icon
    renamed.color = group.color
    return renamed
  }

  private enum CodingKeys: String, CodingKey {
    case id
    case name
    case icon
    case color
  }
}

private let workGroupIdPattern = try! NSRegularExpression(pattern: "^[a-zA-Z0-9_-]{1,64}$")
let workGroupMaxNameLength = 80

/// Desktop's named colours (`WORK_GROUP_COLOR_KEYS` in `shared/workGroups.ts`).
let workGroupColorKeys = ["indigo", "violet", "blue", "cyan", "emerald", "amber", "orange", "rose"]

func normalizeWorkGroupId(_ raw: String?) -> String? {
  guard let raw else { return nil }
  let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
  guard !trimmed.isEmpty,
        workGroupIdPattern.firstMatch(in: trimmed, range: NSRange(trimmed.startIndex..., in: trimmed)) != nil
  else { return nil }
  return trimmed
}

func normalizeWorkGroupName(_ raw: String?) -> String? {
  guard let raw else { return nil }
  var scalars = String.UnicodeScalarView()
  for scalar in raw.unicodeScalars {
    if scalar.value < 0x20 || scalar.value == 0x7f {
      scalars.append(" ")
    } else {
      scalars.append(scalar)
    }
  }
  let cleaned = String(scalars)
    .split(whereSeparator: \.isWhitespace)
    .joined(separator: " ")
  guard !cleaned.isEmpty else { return nil }
  return clampWorkGroupName(cleaned)
}

/// Desktop caps a name at 80 UTF-16 units (`slice(0, 80)`), not 80
/// characters: an emoji counts as two, so the same name keeps the same id
/// whenever the cut falls on a character boundary. Cuts at the last whole
/// character that fits, never through an emoji (desktop can split one).
func clampWorkGroupName(_ name: String) -> String {
  guard name.utf16.count > workGroupMaxNameLength else { return name }
  var units = 0
  var end = name.startIndex
  for index in name.indices {
    let width = name[index].utf16.count
    if units + width > workGroupMaxNameLength { break }
    units += width
    end = name.index(after: index)
  }
  return String(name[..<end])
}

func normalizeWorkGroupIcon(_ raw: String?) -> String? {
  guard let raw else { return nil }
  let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
  guard !trimmed.isEmpty, trimmed.count <= 32 else { return nil }
  let allowed = trimmed.filter { $0.isASCII && ($0.isLetter || $0.isNumber || $0 == "_" || $0 == "-") }
  return allowed.isEmpty ? nil : allowed
}

func normalizeWorkGroupColor(_ raw: String?) -> String? {
  guard let raw else { return nil }
  let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
  guard !trimmed.isEmpty else { return nil }
  if workGroupColorKeys.contains(trimmed) {
    return trimmed
  }
  let hex = trimmed.hasPrefix("#") ? String(trimmed.dropFirst()) : trimmed
  guard hex.count == 6, hex.allSatisfy(\.isHexDigit) else { return nil }
  return "#\(hex)"
}

/// Canonical cross-machine identity key, mirroring desktop's
/// `workGroupCanonicalKey`: groups made independently on two machines with the
/// same name render as one.
func workGroupCanonicalKey(_ group: SessionWorkGroup?) -> String? {
  guard let group else { return nil }
  if let normalizedName = normalizeWorkGroupName(group.name)?.lowercased(), !normalizedName.isEmpty {
    return "name:\(normalizedName)"
  }
  guard let normalizedId = normalizeWorkGroupId(group.id) else { return nil }
  return "id:\(normalizedId)"
}

/// Non-null canonical key for a group (falls back to its id).
func workGroupKey(_ group: SessionWorkGroup) -> String {
  workGroupCanonicalKey(group) ?? group.id
}

func sameWorkGroup(_ a: SessionWorkGroup?, _ b: SessionWorkGroup?) -> Bool {
  guard let a, let b else { return false }
  if a.id == b.id { return true }
  guard let keyA = workGroupCanonicalKey(a) else { return false }
  return keyA == workGroupCanonicalKey(b)
}

/// Every distinct group across the sessions in hand, one entry per canonical
/// key, newest identity details winning per field. Sorted by name, as desktop
/// lists them in its assignment menu.
func collectWorkGroups(_ sessions: [TerminalSessionSummary]) -> [SessionWorkGroup] {
  var byKey: [String: SessionWorkGroup] = [:]
  for session in sessions {
    guard let group = session.workGroup else { continue }
    let key = workGroupKey(group)
    byKey[key] = byKey[key].map { mergeWorkGroup($0, group) } ?? group
  }
  return byKey.values.sorted {
    $0.name.localizedCaseInsensitiveCompare($1.name) == .orderedAscending
  }
}

/// Fold one more copy of a group (same canonical key) into the one in hand.
/// The deterministic id wins when either side has it, so both machines end up
/// naming the same group row; a missing icon or colour is filled from the copy.
func mergeWorkGroup(_ existing: SessionWorkGroup, _ incoming: SessionWorkGroup) -> SessionWorkGroup {
  var merged = existing
  let deterministicId = createSessionWorkGroupId(existing.name)
  if existing.id != deterministicId, incoming.id == deterministicId {
    merged.id = incoming.id
  }
  merged.icon = existing.icon ?? incoming.icon
  merged.color = existing.color ?? incoming.color
  return merged
}

/// Deterministic id for a name (`grp_<slug>_<hash12>`), mirroring desktop's
/// `createSessionWorkGroupId`, so two machines or agents naming the same
/// workstream converge on the exact same id.
func createSessionWorkGroupId(_ name: String) -> String {
  let normalized = normalizeWorkGroupName(name)?.lowercased() ?? name.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
  var slug = ""
  var lastWasDash = false
  for scalar in normalized.unicodeScalars {
    let isAscii = scalar.isASCII
    let isAlnum = isAscii && (CharacterSet.alphanumerics.contains(scalar))
    if isAlnum {
      slug.append(Character(scalar))
      lastWasDash = false
    } else if !lastWasDash, !slug.isEmpty {
      slug.append("-")
      lastWasDash = true
    }
  }
  // Desktop's order: trim the dashes, then cut to 36, so a cut slug can end
  // in a dash there and must here too.
  while slug.hasSuffix("-") { slug.removeLast() }
  slug = String(slug.prefix(36))
  if slug.isEmpty { slug = "group" }
  let hash = workGroupFNV1aHash(normalized)
  return String("grp_\(slug)_\(hash)".prefix(64))
}

/// Two independent 32-bit FNV-1a passes -> 12 hex characters, matching the
/// desktop id hash so a group created here lines up with one created there.
private func workGroupFNV1aHash(_ input: String) -> String {
  var h1: UInt32 = 0x811c9dc5
  var h2: UInt32 = 0x01000193
  for (index, codeUnit) in input.utf16.enumerated() {
    h1 ^= UInt32(codeUnit)
    h1 = h1 &* 0x01000193
    h2 ^= UInt32(codeUnit) ^ UInt32((index + 1) & 0xff)
    h2 = h2 &* 0x85ebca6b
  }
  let first = String(h1, radix: 16)
  let second = String(h2 & 0xffff, radix: 16)
  return String(repeating: "0", count: max(0, 8 - first.count)) + first
    + String(repeating: "0", count: max(0, 4 - second.count)) + second
}

enum SessionWorkGroupCoding {
  private static let sharedDecoderLock = NSLock()
  private static let sharedDecoder = JSONDecoder()

  static func decode(_ raw: String?) -> SessionWorkGroup? {
    guard let raw, !raw.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return nil }
    guard let data = raw.data(using: .utf8) else { return nil }
    sharedDecoderLock.lock()
    defer { sharedDecoderLock.unlock() }
    return try? sharedDecoder.decode(SessionWorkGroup.self, from: data)
  }

  /// Overload for callers that already own a queue-confined `JSONDecoder`
  /// (e.g., `DatabaseService.decoder` / `readDecoder`), avoiding lock overhead.
  static func decode(_ raw: String?, using decoder: JSONDecoder) -> SessionWorkGroup? {
    guard let raw, !raw.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return nil }
    guard let data = raw.data(using: .utf8) else { return nil }
    return try? decoder.decode(SessionWorkGroup.self, from: data)
  }

  /// Sorted keys: the same group always encodes to the same text, which the
  /// conditional rollback (`restoreSessionWorkGroup`) compares against.
  static func encode(_ group: SessionWorkGroup?) -> String? {
    guard let group else { return nil }
    let encoder = JSONEncoder()
    encoder.outputFormatting = [.sortedKeys]
    guard let data = try? encoder.encode(group) else { return nil }
    return String(data: data, encoding: .utf8)
  }
}
