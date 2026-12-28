import SwiftUI

/// The plain chats of the Scouts page, from every computer that lists them, as
/// one sorted list. It outlives the page, so the page opens on the rows it last
/// had, and a read that brought nothing new changes nothing on screen.
@MainActor
final class PersonalChatsModel: ObservableObject {
  static let shared = PersonalChatsModel()

  /// What the list is made from, besides the other computers' chats.
  struct Source: Equatable {
    var accountGeneration: Int
    var workspaceLinkKey: String?
    var workspaceListsWork: Bool
    var workspaceChats: [AgentChatSessionSummary]
    /// The other computers whose work lists, in fleet order.
    var listedKeys: [String]
    /// The account's key of each computer above (the workspace owner first): a pin
    /// is named by it, and it can arrive after the chats.
    var accountKeys: [String?]
    var pins: [String]
  }

  struct Row: Identifiable, Equatable {
    let entry: PersonalChatRowEntry
    /// Nil while the chat's computer has no account key (it can't be pinned).
    let pinId: String?
    let pinned: Bool

    var id: String { entry.id }

    /// By content: two entries of one chat are equal by id alone.
    static func == (lhs: Row, rhs: Row) -> Bool {
      lhs.entry.id == rhs.entry.id && lhs.pinId == rhs.pinId && lhs.pinned == rhs.pinned
        && lhs.entry.summary == rhs.entry.summary
    }
  }

  /// Changes when the other computers' chats did.
  @Published private(set) var revision = 0
  /// Computers whose last read failed, by key, with their names.
  @Published private(set) var failedNames: [String: String] = [:]
  /// False until a read or a saved copy has said what there is: an empty list
  /// before that is "not read yet", not "no chats".
  @Published private(set) var hasAnswered = false
  /// Why the workspace owner's list could not be read, while nothing shows.
  @Published private(set) var readError: String?

  private var accountGeneration: Int?
  private var sessions: [String: [AgentChatSessionSummary]] = [:]
  /// Read since the last publish. One round of reads changes the list once.
  private var arrived: [String: [AgentChatSessionSummary]] = [:]
  private var savedCopiesRead: Set<String> = []
  /// When each working chat was first seen working, as its activity time then.
  private var workingSince: [String: String] = [:]
  private var built: (source: Source, revision: Int, rows: [Row])?
  private var round: Task<Void, Never>?
  /// Computers whose last read failed or took long: a round does not wait for them.
  private var slowKeys: Set<String> = []
  private var readingSlow: Set<String> = []
  /// Counts the person's own changes to each computer's chats: a read that
  /// started before one is out of date when it lands.
  private var writes: [String: Int] = [:]
  /// Deleted here, or made scouts: never listed again, whatever a late read says.
  private(set) var goneSessionIds: Set<String> = []

  private static let readTimeout: UInt64 = 5_000_000_000
  private static let slowAfter: Duration = .milliseconds(1_500)

  // MARK: The list

  /// The sorted list. Cheap to ask for on every draw: it is built again only
  /// when something it is made from changed.
  func rows(for source: Source, sync: SyncService) -> [Row] {
    forgetOtherAccount(source.accountGeneration)
    if let built, built.revision == revision, built.source == source { return built.rows }
    let rows = build(source, sync: sync)
    built = (source, revision, rows)
    return rows
  }

  /// One chat by its ids, from what this phone has saved (no read).
  func savedEntry(sessionId: String, machineKey: String?, sync: SyncService) -> PersonalChatRowEntry? {
    forgetOtherAccount(sync.accountDataGeneration)
    let chats: [AgentChatSessionSummary]
    if let machineKey, machineKey != sync.workspaceMachineKey {
      readSavedCopy(machineKey)
      chats = sessions[machineKey] ?? []
    } else {
      chats = sync.personalChatSessions
    }
    return chats.first { $0.sessionId == sessionId }.map { PersonalChatRowEntry(summary: $0, machineKey: machineKey) }
  }

  private struct SortKey {
    var pin: Int
    var archived: Bool
    /// Waiting on the person, then working, then the rest.
    var tier: Int
    var time: String
    var id: String

    static func precedes(_ a: SortKey, _ b: SortKey) -> Bool {
      if a.pin != b.pin { return a.pin < b.pin }
      if a.archived != b.archived { return !a.archived }
      if a.tier != b.tier { return a.tier < b.tier }
      if a.time != b.time { return a.time > b.time }
      return a.id < b.id
    }
  }

  private func build(_ source: Source, sync: SyncService) -> [Row] {
    let pinOrder = Dictionary(source.pins.enumerated().map { ($1, $0) }, uniquingKeysWith: { first, _ in first })
    var working: [String: String] = [:]
    var seen = Set<String>()
    var keyed: [(row: Row, key: SortKey)] = []

    func add(_ chats: [AgentChatSessionSummary], machineKey: String?) {
      for summary in chats where !goneSessionIds.contains(summary.sessionId) {
        let entry = PersonalChatRowEntry(summary: summary, machineKey: machineKey)
        guard seen.insert(entry.id).inserted else { continue }
        let pinId = sync.chatPinId(fleetKey: machineKey, sessionId: summary.sessionId)
        let pin = pinId.flatMap { pinOrder[$0] }
        var tier = 2
        var time = summary.lastActivityAt
        if summary.awaitingInput == true || summary.status == "awaiting-input" {
          tier = 0
        } else if normalizedWorkChatSessionStatus(session: nil, summary: summary) == "active" {
          // A working chat's activity time moves with every step. Two working
          // chats sorted by it traded places on each read, so each keeps the
          // time it was first seen working.
          tier = 1
          time = workingSince[entry.id] ?? summary.lastActivityAt
          working[entry.id] = time
        }
        keyed.append((
          Row(entry: entry, pinId: pinId, pinned: pin != nil),
          SortKey(pin: pin ?? .max, archived: summary.archivedAt != nil, tier: tier, time: time, id: entry.id)
        ))
      }
    }

    // An offline, parked or disconnected computer's chats are not listed.
    if source.workspaceListsWork { add(source.workspaceChats, machineKey: source.workspaceLinkKey) }
    for key in source.listedKeys {
      readSavedCopy(key)
      add(sessions[key] ?? [], machineKey: key)
    }
    workingSince = working
    return keyed.sorted { SortKey.precedes($0.key, $1.key) }.map(\.row)
  }

  // MARK: The person's own changes

  /// A computer did what the person asked with one chat: the list shows it now,
  /// however long that computer takes to send its list again.
  func noteWrite(_ action: PersonalChatLifecycleAction, on entry: PersonalChatRowEntry) {
    let sessionId = entry.summary.sessionId
    if action == .delete { goneSessionIds.insert(sessionId) }
    if let key = entry.machineKey {
      writes[key, default: 0] += 1
      arrived[key] = nil
      if var chats = sessions[key] {
        if action == .delete {
          chats.removeAll { $0.sessionId == sessionId }
        } else if let index = chats.firstIndex(where: { $0.sessionId == sessionId }) {
          chats[index].archivedAt = action == .archive ? ISO8601DateFormatter().string(from: Date()) : nil
        }
        keep(chats, for: key)
      }
    }
    revision &+= 1
  }

  /// The chat is a scout's now.
  func noteMadeScout(sessionId: String) {
    guard goneSessionIds.insert(sessionId).inserted else { return }
    revision &+= 1
  }

  // MARK: Reads

  /// Reads every connected computer's list. One round at a time: a second
  /// asker waits for the one that runs.
  func refresh(sync: SyncService, fleet: MachineFleet) async {
    if let round {
      await round.value
      return
    }
    let task = Task { @MainActor in
      await readAll(sync: sync, fleet: fleet)
      round = nil
    }
    round = task
    await task.value
  }

  /// A read that is sure to have started after the caller's own write.
  func refreshAfterWrite(sync: SyncService, fleet: MachineFleet) async {
    await round?.value
    await refresh(sync: sync, fleet: fleet)
  }

  private func readAll(sync: SyncService, fleet: MachineFleet) async {
    guard sync.supportsPersonalChats || !fleet.liveMachineKeys.isEmpty else {
      // Connected to a computer that lists no chats: that is an answer.
      if sync.presentedLink == .live, !hasAnswered { hasAnswered = true }
      return
    }
    let generation = sync.accountDataGeneration
    forgetOtherAccount(generation)
    // A computer whose app has no personal chats has nothing to list; that is
    // not a failure.
    let machines = fleet.machines.filter {
      fleet.isLive($0.machineKey)
        && fleet.connection(for: $0.machineKey)?.supportsAction("personalChats.list") == true
    }
    // One that went offline or left the fleet is no longer a failure.
    let liveKeys = Set(machines.map(\.machineKey))
    let failures = failedNames.filter { liveKeys.contains($0.key) }
    if failures != failedNames { failedNames = failures }

    for machine in machines where slowKeys.contains(machine.machineKey) && !readingSlow.contains(machine.machineKey) {
      readingSlow.insert(machine.machineKey)
      Task { @MainActor in
        await read(machine, sync: sync, generation: generation)
        readingSlow.remove(machine.machineKey)
        publishArrived()
      }
    }
    await withTaskGroup(of: Void.self) { group in
      group.addTask { @MainActor in await self.readFocused(sync) }
      for machine in machines where !slowKeys.contains(machine.machineKey) {
        group.addTask { @MainActor in
          await self.read(machine, sync: sync, generation: generation)
          // Filling an empty page moves nothing, so its first rows don't wait.
          if self.built?.rows.isEmpty != false { self.publishArrived() }
        }
      }
    }
    publishArrived()
    if generation == accountGeneration, !hasAnswered { hasAnswered = true }
  }

  private func read(_ machine: MachineFleet.Machine, sync: SyncService, generation: Int) async {
    let key = machine.machineKey
    let write = writes[key, default: 0]
    let started = ContinuousClock.now
    // A failed read keeps the rows this computer had; the page says it failed.
    let chats = try? await sync.refreshPersonalChats(
      includeArchived: true,
      timeoutNanoseconds: Self.readTimeout,
      machineKey: key
    )
    // An account that left during the read took these chats with it.
    guard sync.accountDataGeneration == generation, accountGeneration == generation else { return }
    guard let chats else {
      slowKeys.insert(key)
      if failedNames[key] != machine.name { failedNames[key] = machine.name }
      return
    }
    if started.duration(to: .now) > Self.slowAfter { slowKeys.insert(key) } else { slowKeys.remove(key) }
    if failedNames[key] != nil { failedNames[key] = nil }
    // The person changed a chat there meanwhile: this list may not have it yet.
    guard writes[key, default: 0] == write else {
      await read(machine, sync: sync, generation: generation)
      return
    }
    arrived[key] = chats
  }

  private func readFocused(_ sync: SyncService) async {
    guard sync.supportsPersonalChats, sync.canInvokeRemoteAction("personalChats.list") else { return }
    do {
      // It lands in `sync.personalChatSessions`, which the list is built from.
      _ = try await sync.refreshPersonalChats(includeArchived: true, timeoutNanoseconds: Self.readTimeout)
      if readError != nil { readError = nil }
    } catch {
      guard built?.rows.isEmpty != false, !sync.presentedConnectionState.isHostUnreachable else { return }
      readError = error.localizedDescription
    }
  }

  private func publishArrived() {
    guard !arrived.isEmpty else { return }
    var changed = false
    for (key, chats) in arrived where sessions[key] != chats {
      keep(chats, for: key)
      changed = true
    }
    arrived.removeAll()
    if changed { revision &+= 1 }
    if !hasAnswered { hasAnswered = true }
  }

  private func keep(_ chats: [AgentChatSessionSummary], for key: String) {
    sessions[key] = chats
    savedCopiesRead.insert(key)
    if let data = try? JSONEncoder().encode(chats) {
      ADESharedContainer.defaults.set(data, forKey: Self.savedCopyKey(key))
    }
  }

  private func readSavedCopy(_ machineKey: String) {
    guard savedCopiesRead.insert(machineKey).inserted, sessions[machineKey] == nil,
          let data = ADESharedContainer.defaults.data(forKey: Self.savedCopyKey(machineKey)),
          let chats = try? JSONDecoder().decode([AgentChatSessionSummary].self, from: data) else { return }
    sessions[machineKey] = chats
  }

  /// The account that wrote these chats left this phone (`SyncService` deletes
  /// the saved copies). Nothing of it may show under the next one.
  private func forgetOtherAccount(_ generation: Int) {
    guard accountGeneration != generation else { return }
    let isFirst = accountGeneration == nil
    accountGeneration = generation
    guard !isFirst else { return }
    sessions.removeAll()
    arrived.removeAll()
    savedCopiesRead.removeAll()
    workingSince.removeAll()
    slowKeys.removeAll()
    writes.removeAll()
    goneSessionIds.removeAll()
    built = nil
    // Asked from a view's body: publish on the next turn.
    Task { @MainActor in
      failedNames = [:]
      hasAnswered = false
      readError = nil
    }
  }

  private static func savedCopyKey(_ machineKey: String) -> String {
    syncFleetPersonalChatsCacheKeyPrefix + Data(machineKey.utf8).base64EncodedString()
  }

  #if DEBUG
  /// The preview screens' chats, in the order given, pinned ones first.
  static func fixtureRows(_ chats: [AgentChatSessionSummary], pins: [String]) -> [Row] {
    let rows = chats.map { summary -> Row in
      let pinId = BotRegistry.chatPinId(machineKey: "fixture-studio", sessionId: summary.sessionId)
      return Row(
        entry: PersonalChatRowEntry(summary: summary, machineKey: nil),
        pinId: pinId,
        pinned: pinId.map(pins.contains) ?? false
      )
    }
    return rows.filter(\.pinned) + rows.filter { !$0.pinned }
  }
  #endif
}

/// A list's rows, held in place while a finger is on it or it is still moving:
/// rows that trade places then are read (or tapped) wrong. The newest words
/// still show; the new order comes when the list is at rest.
@MainActor
final class ScoutsRestingRows<Row: Identifiable>: ObservableObject {
  /// Changes when a held order may show.
  @Published private var settled = 0
  private(set) var shown: [Row] = []
  private var question: [String] = []
  private var moving = false
  private var heldBack = false

  /// `question` is what the person asked to see (a search, a filter, a pin):
  /// a new one is answered at once.
  func rows(_ fresh: [Row], for question: [String]) -> [Row] {
    guard moving, question == self.question, !fresh.elementsEqual(shown, by: { $0.id == $1.id }) else {
      shown = fresh
      self.question = question
      heldBack = false
      return fresh
    }
    heldBack = true
    let newest = Dictionary(fresh.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
    shown = shown.map { newest[$0.id] ?? $0 }
    return shown
  }

  func setMoving(_ next: Bool) {
    guard moving != next else { return }
    moving = next
    if !next, heldBack {
      heldBack = false
      settled &+= 1
    }
  }
}

extension SyncService {
  /// `canInvokeRemoteAction` for drawing a button: a link that is only dialing
  /// again after a return to the app keeps the buttons it had.
  func presentsRemoteAction(_ action: String) -> Bool {
    canInvokeRemoteAction(action) || (presentedLink == .resuming && supportsRemoteAction(action))
  }

  /// `botHomeView` for drawing: a computer whose link is dialing again after a
  /// return to the app is not offline yet.
  func presentedBotHomeView(_ bot: BotSummary) -> BotHomeView {
    var home = botHomeView(bot)
    guard home.offline, let key = home.fleetKey else { return home }
    if key == workspaceMachineKey {
      home.offline = !presentedLink.showsLive
    } else if let machine = machineFleet?.machine(for: key), machine.listsWork {
      switch machine.state {
      case .connecting: home.offline = false
      default: break
      }
    }
    return home
  }
}
