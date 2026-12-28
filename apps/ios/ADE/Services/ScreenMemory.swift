import Foundation

/// What each screen last showed, in memory for the life of the process, so a
/// screen opened again draws it on its first frame instead of an empty page or
/// a skeleton.
///
/// Read it in `State(initialValue:)` or a model's `init`, and store into it
/// when the screen's data changes. It is a copy for the first frame, never the
/// source of truth: the screen still reads the database and the computer, and
/// replaces the copy in place.
///
/// Having no entry means "never read", which is not the same as an entry with
/// no rows: only the second one may draw an empty state.
@MainActor
final class ScreenMemory {
  static let shared = ScreenMemory()

  struct Key: Hashable {
    /// The screen, and what it shows ("lane-detail:<lane id>").
    let screen: String
    /// Whose rows these are: `SyncService.screenScope`, so one project's rows
    /// never show under another's.
    let scope: String

    init(_ screen: String, scope: String) {
      self.screen = screen
      self.scope = scope
    }

    /// Some scopes name a computer before the project ("<computer>|<project>").
    fileprivate func rekeyed(from old: String, to new: String) -> Key {
      if scope == old { return Key(screen, scope: new) }
      guard scope.hasSuffix("|" + old) else { return self }
      return Key(screen, scope: String(scope.dropLast(old.count)) + new)
    }
  }

  private var values: [Key: Any] = [:]
  /// Oldest use first.
  private var order: [Key] = []
  private let limit: Int

  init(limit: Int = 96) {
    self.limit = limit
  }

  func value<Value>(_ screen: String, scope: String, as type: Value.Type = Value.self) -> Value? {
    let key = Key(screen, scope: scope)
    guard let value = values[key] as? Value else { return nil }
    touch(key)
    return value
  }

  func store<Value>(_ value: Value, _ screen: String, scope: String) {
    let key = Key(screen, scope: scope)
    values[key] = value
    touch(key)
    while order.count > limit {
      values[order.removeFirst()] = nil
    }
  }

  func remove(_ screen: String, scope: String) {
    let key = Key(screen, scope: scope)
    values[key] = nil
    order.removeAll { $0 == key }
  }

  /// Keeps only the `limit` last used values of one type.
  func keepNewest<Value>(_ limit: Int, of type: Value.Type) {
    let keys = order.filter { values[$0] is Value }
    for key in keys.dropLast(limit) { remove(key.screen, scope: key.scope) }
  }

  /// The tabs' own lists: the rows of one copy of a project, by that copy's
  /// ids. Another copy of the project reads its own rows.
  static let listsOfOneCopy: Set<String> = [
    "work-list", "work-list-any-copy", "lanes-root", "prs-list", "files-tab", "files-tab:tree",
  ]

  /// The open project goes on under another scope: what its screens showed
  /// goes with it. Where both scopes have a value, the one used last stays.
  func rekey(from old: String, to new: String, except screens: Set<String> = []) {
    guard old != new else { return }
    var kept: [Key: Any] = [:]
    var newestFirst: [Key] = []
    for key in order.reversed() {
      let next = screens.contains(key.screen) ? key : key.rekeyed(from: old, to: new)
      guard kept[next] == nil, let value = values[key] else { continue }
      kept[next] = value
      newestFirst.append(next)
    }
    values = kept
    order = newestFirst.reversed()
  }

  /// Sign-out, or another account.
  func removeAll() {
    values.removeAll()
    order.removeAll()
  }

  private func touch(_ key: Key) {
    if order.last == key { return }
    order.removeAll { $0 == key }
    order.append(key)
  }
}

/// What the screens last showed and where they were left goes with the account
/// it was read with. The one list of those stores.
@MainActor
func removeSavedScreens() {
  ScreenMemory.shared.removeAll()
  HubCardsModel.purge()
  WorkListSavedChats.removeAll()
  WorkSignedOutAgents.removeAll()
  ChatReaderPlaceStore.removeAll()
  WorkProofShapes.removeAll()
  workPurgeMarkdownRenderCaches()
  rosterResetProjectIndexCache()
  clearWorkRemoteRepoMemos()
}
