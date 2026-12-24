import Foundation

/// The place each part of the app was left in, on disk, so a launch after iOS
/// ended the app opens there on its first frame.
///
/// A screen reads its route in `State(initialValue:)` (never in a `.task`: that
/// draws the root list first) and writes it from the `.onChange` that tracks
/// what is open. Ids and small choices only: no transcript, prompt or draft
/// text goes in here (drafts have `WorkComposerDraftStore`).
///
/// The open project and its open Work chat keep their own marker in
/// `SyncService` (`persistProjectRouteMarker`), which also decides whether the
/// app opens in the project at all.
@MainActor
final class AppRestorationStore {
  static let shared = AppRestorationStore()

  /// One remembered route per part of the app.
  enum Slot: String, CaseIterable {
    case work, lanes, prs, files, scouts, hub
    /// The row a tab's list was left on (`SavedListRow`). Its own slot: it is
    /// written after every scroll.
    case workList, lanesList, prsList
  }

  /// The slots the open project's tabs write, each with `openProjectScope`.
  private static let projectSlots: Set<Slot> = [
    .work, .lanes, .prs, .files, .workList, .lanesList, .prsList,
  ]

  /// The same window the project marker uses, counted from the last use of the
  /// app, not from the last navigation.
  static let window: TimeInterval = syncProjectRouteRestoreWindow
  static let defaultsKey = "ade.restoration.v1"

  private struct Entry: Codable, Equatable {
    /// The project (or account, for the Hub and the Scouts) it belongs to.
    var scope: String
    var route: Data
  }

  private struct Snapshot: Codable, Equatable {
    var savedAt: Date
    var entries: [String: Entry] = [:]
  }

  private let defaults: UserDefaults
  private var snapshot: Snapshot
  private var isDirty = false

  init(defaults: UserDefaults = .standard, now: Date = Date()) {
    self.defaults = defaults
    let stored = defaults.data(forKey: Self.defaultsKey)
      .flatMap { try? JSONDecoder().decode(Snapshot.self, from: $0) }
    if let stored, now.timeIntervalSince(stored.savedAt) <= Self.window, stored.savedAt <= now.addingTimeInterval(60) {
      snapshot = stored
    } else {
      snapshot = Snapshot(savedAt: now)
    }
  }

  /// The route saved for `slot`, only when it was saved in this `scope`.
  func route<Route: Decodable>(_ slot: Slot, scope: String?, as type: Route.Type = Route.self) -> Route? {
    guard let scope, let entry = snapshot.entries[slot.rawValue], entry.scope == scope else { return nil }
    return try? JSONDecoder().decode(type, from: entry.route)
  }

  /// Remembers what is open, or forgets it (`nil`: the person went back to the
  /// root, and a later launch must not reopen what they closed).
  func setRoute<Route: Encodable>(_ route: Route?, for slot: Slot, scope: String?) {
    // A tab saves once more as it is taken down. After a sign-out that would
    // bring a file path or a lane back to the disk, and after a switch it would
    // replace what the project open now has saved.
    if let scope, Self.projectSlots.contains(slot), let sync = SyncService.shared, sync.openProjectScope != scope {
      return
    }
    let entry: Entry? = scope.flatMap { scope in
      route.flatMap { try? JSONEncoder().encode($0) }.map { Entry(scope: scope, route: $0) }
    }
    // Leaving a scope says nothing about what another scope had open.
    if entry == nil, let scope, let saved = snapshot.entries[slot.rawValue], saved.scope != scope { return }
    guard snapshot.entries[slot.rawValue] != entry else { return }
    snapshot.entries[slot.rawValue] = entry
    scheduleSave()
  }

  /// The part starts at its root next, whatever project it was left in.
  func forget(_ slot: Slot) {
    guard snapshot.entries.removeValue(forKey: slot.rawValue) != nil else { return }
    scheduleSave()
  }

  /// The app is leaving the screen: the last moment before iOS may end it.
  /// Stamps this as the last use, so the window counts from here.
  func noteEnteringBackground(now: Date = Date()) {
    snapshot.savedAt = now
    save()
  }

  /// Another project id for the same folder on the same computer: what is open
  /// in it is still open.
  func rekey(from old: String, to new: String) {
    guard old != new else { return }
    var changed = false
    for (slot, var entry) in snapshot.entries where entry.scope == old {
      entry.scope = new
      snapshot.entries[slot] = entry
      changed = true
    }
    if changed { scheduleSave() }
  }

  /// Sign-out, or another account: nothing of the last one may come back.
  func removeAll() {
    snapshot = Snapshot(savedAt: Date())
    isDirty = false
    defaults.removeObject(forKey: Self.defaultsKey)
  }

  /// At most one write per main-queue turn, after the navigation it records.
  private func scheduleSave() {
    guard !isDirty else { return }
    isDirty = true
    DispatchQueue.main.async { [weak self] in
      guard let self, self.isDirty else { return }
      self.snapshot.savedAt = Date()
      self.save()
    }
  }

  private func save() {
    isDirty = false
    guard let data = try? JSONEncoder().encode(snapshot) else { return }
    defaults.set(data, forKey: Self.defaultsKey)
  }
}
