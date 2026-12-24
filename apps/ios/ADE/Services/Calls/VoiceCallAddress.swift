import Foundation

/// The addresses calls carry in the iPhone's Contacts, Recents and Siri. Every
/// scout has its own, so an old contact card or Recents row always reaches the
/// same scout. They look like email but receive none.
///
/// The name in front is only for reading. A renamed scout keeps its calls: the
/// end of its id is what counts.
enum VoiceCallAddress: Equatable {
  case scout(idSuffix: String)
  case chat(idSuffix: String)

  static let scoutDomain = "scouts.daex.dev"
  static let chatDomain = "chats.daex.dev"
  private static let scoutSuffixLength = 6
  private static let chatSuffixLength = 12

  static func address(scoutId: String, name: String) -> String {
    "\(slug(name) ?? "scout")-\(scoutId.suffix(scoutSuffixLength).lowercased())@\(scoutDomain)"
  }

  static func address(sessionId: String) -> String {
    "chat-\(chatSuffix(sessionId))@\(chatDomain)"
  }

  static func chatSuffix(_ sessionId: String) -> String {
    String(sessionId.lowercased().filter { $0.isASCII && ($0.isLetter || $0.isNumber) }.suffix(chatSuffixLength))
  }

  init?(_ address: String) {
    let parts = address.trimmingCharacters(in: .whitespacesAndNewlines).lowercased().split(separator: "@")
    guard parts.count == 2, let suffix = parts[0].split(separator: "-").last.map(String.init) else { return nil }
    switch parts[1] {
    case Self.scoutDomain where suffix.count == Self.scoutSuffixLength: self = .scout(idSuffix: suffix)
    case Self.chatDomain where !suffix.isEmpty: self = .chat(idSuffix: suffix)
    default: return nil
    }
  }

  /// The one scout whose id ends this way.
  static func scoutId(idSuffix: String, in ids: [String]) -> String? {
    let matches = ids.filter { $0.lowercased().hasSuffix(idSuffix) }
    return matches.count == 1 ? matches[0] : nil
  }

  private static func slug(_ name: String) -> String? {
    let plain = name.folding(options: [.diacriticInsensitive, .caseInsensitive], locale: Locale(identifier: "en_US_POSIX"))
    let words = plain.lowercased().split { !($0.isASCII && ($0.isLetter || $0.isNumber)) }
    let slug = words.joined(separator: "-").prefix(24).trimmingCharacters(in: CharacterSet(charactersIn: "-"))
    return slug.isEmpty ? nil : slug
  }
}

/// The project chats called from this phone, so a Recents row finds its chat.
/// Recents keeps only the address, and a chat's id can't be read back from it.
@MainActor
enum CalledChats {
  struct Entry: Codable, Equatable {
    var sessionId: String
    var title: String
  }

  private static let key = "ade.voice.calledChats"
  /// About what Recents shows.
  private static let limit = 100

  static func remember(sessionId: String, title: String, in defaults: UserDefaults = .standard) {
    var all = entries(in: defaults).filter { $0.sessionId != sessionId }
    all.append(Entry(sessionId: sessionId, title: title))
    defaults.set(try? JSONEncoder().encode(Array(all.suffix(limit))), forKey: key)
  }

  static func find(idSuffix: String, in defaults: UserDefaults = .standard) -> Entry? {
    entries(in: defaults).last { VoiceCallAddress.chatSuffix($0.sessionId) == idSuffix }
  }

  /// Another account's chats must not be called from this one.
  static func forget(in defaults: UserDefaults = .standard) { defaults.removeObject(forKey: key) }

  private static func entries(in defaults: UserDefaults) -> [Entry] {
    defaults.data(forKey: key).flatMap { try? JSONDecoder().decode([Entry].self, from: $0) } ?? []
  }
}
