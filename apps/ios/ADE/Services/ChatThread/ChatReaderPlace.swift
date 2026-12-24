import Foundation

/// Where the reader is in a chat they scrolled up in: one row, and how far its
/// top sits from the top edge of the transcript. A chat with no place follows
/// its newest message.
struct ChatReaderPlace: Codable, Equatable, Sendable {
  var rowId: String
  /// The row's own time, to find the nearest row when `rowId` is gone (a
  /// rewritten history, a turn that folded).
  var timestamp: String?
  var offsetFromTop: Double
  /// The band the header covered then. Another display, or the same one turned,
  /// can have a taller one.
  var topInset: Double? = nil
}

/// The reader's place per chat, on disk, so a chat opens where it was left
/// after iOS ended the app too. Ids, times and offsets only, never text.
@MainActor
enum ChatReaderPlaceStore {
  static let defaultsKey = "ade.chat.readerPlaces.v1"
  nonisolated static let limit = 50

  struct Entry: Codable, Equatable {
    var key: String
    var place: ChatReaderPlace
  }

  /// Oldest first. Nil until the first read.
  private static var loaded: [Entry]?

  private static var entries: [Entry] {
    get {
      if let loaded { return loaded }
      let stored = UserDefaults.standard.data(forKey: defaultsKey)
        .flatMap { try? JSONDecoder().decode([Entry].self, from: $0) } ?? []
      let places = onePerChat(stored)
      loaded = places
      return places
    }
    set {
      loaded = newValue
      if newValue.isEmpty {
        UserDefaults.standard.removeObject(forKey: defaultsKey)
      } else if let data = try? JSONEncoder().encode(newValue) {
        UserDefaults.standard.set(data, forKey: defaultsKey)
      }
    }
  }

  /// A chat had one place for each scope it was opened in, with the scope in
  /// the middle of its key. The newest is its place now.
  nonisolated static func onePerChat(_ entries: [Entry]) -> [Entry] {
    entries.reduce(into: []) { places, entry in
      guard let machineEnd = entry.key.firstIndex(of: "|"), let chatStart = entry.key.lastIndex(of: "|"),
            machineEnd < chatStart else { return }
      let key = "\(entry.key[..<machineEnd])|\(ChatLogKey.everyPlace)|\(entry.key[entry.key.index(after: chatStart)...])"
      places = updating(places, key: key, place: entry.place)
    }
  }

  static func place(for key: ChatThreadKey) -> ChatReaderPlace? {
    entries.last { $0.key == key.description }?.place
  }

  /// `nil`: the reader is at the newest message again.
  static func set(_ place: ChatReaderPlace?, for key: ChatThreadKey) {
    let next = updating(entries, key: key.description, place: place)
    if next != entries { entries = next }
  }

  /// Pure, so the limit and the order can be tested without a disk.
  nonisolated static func updating(_ entries: [Entry], key: String, place: ChatReaderPlace?) -> [Entry] {
    var next = entries.filter { $0.key != key }
    if let place {
      next.append(Entry(key: key, place: place))
      next.removeFirst(max(0, next.count - limit))
    }
    return next
  }

  static func removeChat(sessionId: String) {
    removeAll { $0.hasSuffix("|\(sessionId)") }
  }

  static func removeMachine(_ machineKey: String) {
    removeAll { $0.hasPrefix("\(machineKey)|") }
  }

  /// Sign-out: which chats an account read is part of its data.
  static func removeAll() {
    entries = []
  }

  private static func removeAll(where matches: (String) -> Bool) {
    let kept = entries.filter { !matches($0.key) }
    if kept.count != entries.count { entries = kept }
  }
}
