import Foundation

// Lane focus for the Work list: one status per lane, and the "Fold busy lanes"
// rule that files a lane under the Working shelf while nothing in it is waiting
// on the user. Same rules as desktop
// `apps/desktop/src/renderer/components/terminals/workLaneFocus.ts`. Two inputs
// differ only in where they come from: a row is seen once the user has left it
// (`WorkSeenStore`, stamped by the screen), and a launch with no session
// row yet is already a row here, because iOS merges launches into the roster.

/// A lane's rolled-up status, in the desktop board's column vocabulary and
/// priority order: Needs you > Working > Waiting > Done.
enum WorkLaneFocusStatus: Int, Comparable, Hashable {
  case needsYou = 0
  case working
  case waiting
  case done

  static func < (lhs: WorkLaneFocusStatus, rhs: WorkLaneFocusStatus) -> Bool {
    lhs.rawValue < rhs.rawValue
  }

  /// The board column word and accent, read from the status chips so the lane
  /// dot and the chips can never name or colour the same state differently.
  var statusFilter: WorkSessionStatusFilter {
    switch self {
    case .needsYou: return .needsYou
    case .working: return .working
    case .waiting: return .waiting
    case .done: return .done
    }
  }
}

struct WorkRowFocus: Equatable {
  let status: WorkLaneFocusStatus
  /// True when this row alone keeps its lane out of the Working shelf.
  let holdsOut: Bool
  /// An overdue scheduled wake is a finish that must remain visible even
  /// after it is seen, including when the row is nested under another chat.
  let missedWake: Bool
  /// Whether a Working/Waiting row counts as busy work for the fold. Only agent
  /// rows do: a plain shell (a dev server, an App Control shell) runs forever,
  /// so it must not keep a lane folded once its chat is done.
  var countsAsBusy = true
  /// A chat between turns (ready/idle) with nothing scheduled. Only such a row
  /// may be lifted to Waiting by work it is waiting on: a failed or stopped
  /// chat still needs the user. Mirrors desktop `resting`.
  var resting = false
  /// The row's last turn failed (files under `.done`, but Workstream Groups
  /// hold out unseen failures while allowing unseen clean finishes to fold).
  /// Mirrors desktop `WorkRowFocus.failed`.
  var failed = false
}

/// Has the user left this row since it last finished?
func workIsRowSeen(session: TerminalSessionSummary, seenAt: Date?) -> Bool {
  guard let seenAt else { return false }
  var finished = workParsedDate(session.startedAt) ?? .distantPast
  for value in [session.lastActivityAt, session.endedAt, session.activityStatusChangedAt] {
    if let parsed = value.flatMap(workParsedDate), parsed > finished { finished = parsed }
  }
  return seenAt >= finished
}

/// How long a live turn may produce no output before it counts as stalled.
/// Mirrors desktop `TURN_STALL_AFTER_MS`.
let workTurnStallAfterSeconds: TimeInterval = 5 * 60

/// When a live turn known to own no open work will cross `workTurnStallAfterSeconds`,
/// or nil when the turn cannot stall (missing turn start or open work unknown / > 0).
/// Silence counts from the later of the last output and the turn's start, so a turn
/// never inherits the previous turn's quiet stretch. Mirrors desktop
/// `turnSilenceAnchorMs + TURN_STALL_AFTER_MS`.
func workTurnStallDeadline(
  currentTurnStartedAt: String?,
  lastActivityAt: String?,
  turnOpenWorkCount: Int?
) -> Date? {
  guard turnOpenWorkCount == 0, let turnStart = workParsedDate(currentTurnStartedAt) else { return nil }
  var silentSince = turnStart
  if let activity = workParsedDate(lastActivityAt), activity > silentSince { silentSince = activity }
  return silentSince.addingTimeInterval(workTurnStallAfterSeconds)
}

/// A live turn known to own no open work, silent past the stall bar. Silence
/// counts from the later of the last output and the turn's start, so a turn
/// never inherits the previous turn's quiet stretch. A missing open-work count
/// (an older host) is unknown, not zero, so it never stalls. Mirrors desktop
/// `sessionTurnStallMs`.
func workTurnIsStalled(
  currentTurnStartedAt: String?,
  lastActivityAt: String?,
  turnOpenWorkCount: Int?,
  now: Date
) -> Bool {
  guard let deadline = workTurnStallDeadline(
    currentTurnStartedAt: currentTurnStartedAt,
    lastActivityAt: lastActivityAt,
    turnOpenWorkCount: turnOpenWorkCount
  ) else { return false }
  return now >= deadline
}

/// Live scheduled-wake timestamp for a row, preferring a fresh chat summary
/// over the session projection.
func workEffectiveNextWakeAt(
  session: TerminalSessionSummary?,
  summary: AgentChatSessionSummary?
) -> String? {
  summary?.nextWakeAt ?? session?.nextWakeAt
}

/// Live turn open-work count for a row, preferring a fresh chat summary over
/// the session projection.
func workEffectiveTurnOpenWorkCount(
  session: TerminalSessionSummary?,
  summary: AgentChatSessionSummary?
) -> Int? {
  summary?.turnOpenWorkCount ?? session?.turnOpenWorkCount
}

/// Whether a resting chat carries a live Jev `awaitingOwnWorkAt` verdict,
/// preferring a fresh chat summary over the session projection.
func workEffectiveAwaitingOwnWork(
  session: TerminalSessionSummary?,
  summary: AgentChatSessionSummary?
) -> Bool {
  let raw = summary?.awaitingOwnWorkAt ?? session?.awaitingOwnWorkAt
  return !(raw?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true)
}

/// One row's place in its lane's focus, or nil for a snoozed, settled or
/// archived row (those have their own shelves).
func workRowFocus(
  session: TerminalSessionSummary,
  summary: AgentChatSessionSummary?,
  archived: Bool,
  seen: Bool,
  now: Date
) -> WorkRowFocus? {
  if archived { return nil }
  if session.isFiledAsSnoozed(summary: summary, now: now) { return nil }
  let state = workCanonicalSessionState(session: session, summary: summary, now: now)
  let phase = state.phase
  let effectiveNextWakeAt = workEffectiveNextWakeAt(session: session, summary: summary)
  switch phase {
  case .needsYou:
    return WorkRowFocus(status: .needsYou, holdsOut: true, missedWake: false)
  case .starting, .running:
    // A PR watch must not hide a wake that came due and never ran. Mirrors
    // desktop `workRowFocus`.
    if state.restingOnPrWatch,
       workParsedDate(effectiveNextWakeAt) != nil,
       !workScheduledWakeIsPending(effectiveNextWakeAt, now: now) {
      return WorkRowFocus(status: .working, holdsOut: true, missedWake: true)
    }
    // A live turn that went silent with no open work may be stuck. It stays
    // filed as running, but like a stale run it holds its lane out of the
    // fold, so the user sees it instead of trusting a dead "Working".
    if workTurnIsStalled(
      currentTurnStartedAt: summary?.currentTurnStartedAt ?? session.currentTurnStartedAt,
      // Same clock as the stale check: the chat summary moves on every event.
      lastActivityAt: summary?.lastActivityAt ?? session.lastActivityAt,
      turnOpenWorkCount: workEffectiveTurnOpenWorkCount(session: session, summary: summary),
      now: now
    ) {
      return WorkRowFocus(status: .working, holdsOut: true, missedWake: false)
    }
    // Working, as the row's own status says; a lane PR wait does not
    // override a live turn (same rule as desktop `workLaneFocus.ts`).
    return WorkRowFocus(status: .working, holdsOut: false, missedWake: false)
  case .stale:
    // Still filed as running, but it may be stuck: never hide it.
    return WorkRowFocus(status: .working, holdsOut: true, missedWake: false)
  case .settled:
    return nil
  case .ready, .idle:
    if workScheduledWakeIsPending(effectiveNextWakeAt, now: now) {
      return WorkRowFocus(status: .waiting, holdsOut: false, missedWake: false)
    }
    // Same rule as desktop `scheduledWakeState`: only a wake that parses can be
    // missed; an unreadable value is no wake at all.
    if workParsedDate(effectiveNextWakeAt) != nil {
      return WorkRowFocus(status: .done, holdsOut: true, missedWake: true)
    }
    // A clean finish does not hold a busy lane out of the Working shelf
    // ("Done is not a request", matching desktop `workLaneFocus.ts` and
    // `docs/features/terminals-and-sessions/ui-surfaces.md`).
    return WorkRowFocus(status: .done, holdsOut: false, missedWake: false, resting: true)
  case .failed:
    // An unacknowledged failure holds its lane out until the user leaves it.
    return WorkRowFocus(status: .done, holdsOut: !seen, missedWake: false, failed: true)
  case .stopped, .ended:
    // The turn is over by the user's own choice or the runtime's own exit:
    // rides along like a clean finish without holding a busy lane out.
    return WorkRowFocus(status: .done, holdsOut: false, missedWake: false)
  }
}

/// The chat that launched a row: its nesting parent, else the agent that started
/// it with `--no-parent`. Mirrors desktop `launcherSessionId`. The parent falls
/// back to the chat summary when the sync row has not hydrated its lineage yet.
func workLauncherSessionId(_ session: TerminalSessionSummary, summary: AgentChatSessionSummary?) -> String? {
  let candidates = [
    session.orchestrationParentSessionId,
    summary?.orchestrationParentSessionId,
    session.launchedBySessionId,
    summary?.launchedBySessionId,
  ]
  for raw in candidates {
    let id = raw?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    if !id.isEmpty { return id }
  }
  return nil
}

/// Applies the lane-list overlays after the row's own focus is known. A nested
/// Done row is omitted before anything else, like desktop `laneRowFocus`. A busy
/// subagent then turns a resting Done parent into Waiting; ordinary Done children
/// are omitted, while missed wakes stay counted even when nested.
func workCountedRowFocus(
  session: TerminalSessionSummary,
  summary: AgentChatSessionSummary?,
  archived: Bool,
  seen: Bool,
  busySubagentParent: Bool,
  nestedChild: Bool,
  now: Date
) -> WorkRowFocus? {
  guard var focus = workRowFocus(
    session: session,
    summary: summary,
    archived: archived,
    seen: seen,
    now: now
  ) else { return nil }

  if focus.status == .done, !focus.missedWake, nestedChild { return nil }
  let phase = workCanonicalSessionState(session: session, summary: summary, now: now).phase
  if (phase == .ready || phase == .idle), focus.status == .done,
     !focus.missedWake, busySubagentParent {
    focus = WorkRowFocus(status: .waiting, holdsOut: false, missedWake: false)
  }
  if !isWorkAgentToolType(session.toolType) { focus.countsAsBusy = false }
  return focus
}

/// One row of a lane's roster, with the inputs `workCountedRowFocus` reads.
struct WorkLaneRosterRow {
  let session: TerminalSessionSummary
  let summary: AgentChatSessionSummary?
  let archived: Bool
  let seen: Bool
  let busySubagentParent: Bool
  let nestedChild: Bool
}

/// A lane's counted focus rows, one per roster row (nil when the row takes no
/// part). Each row's focus is computed once. The busy agent rows are read from
/// those rows, and a finished helper whose launcher is one of them is then
/// dropped. Busy never depends on `seen`, and a busy row is never finished.
///
/// A resting chat whose last reply said it waits on its own work
/// (`awaitingOwnWorkAt`, read by Jev at turn end) is Waiting, but only while a
/// chat it launched is busy in this lane; the verdict alone never folds a lane.
/// Mirrors desktop `laneFocusRows`.
func workLaneCountedFocus(_ roster: [WorkLaneRosterRow], now: Date) -> [WorkRowFocus?] {
  var rows: [WorkRowFocus?] = roster.map { row in
    workCountedRowFocus(
      session: row.session,
      summary: row.summary,
      archived: row.archived,
      seen: row.seen,
      busySubagentParent: row.busySubagentParent,
      nestedChild: row.nestedChild,
      now: now
    )
  }
  var busyIds: Set<String> = []
  for index in roster.indices {
    guard let focus = rows[index] else { continue }
    if !focus.holdsOut, focus.status == .working || focus.status == .waiting, focus.countsAsBusy {
      busyIds.insert(roster[index].session.id)
    }
  }
  var busyLauncherIds: Set<String> = []
  for index in roster.indices where busyIds.contains(roster[index].session.id) {
    let row = roster[index]
    if let launcher = workLauncherSessionId(row.session, summary: row.summary), launcher != row.session.id {
      busyLauncherIds.insert(launcher)
    }
  }
  for index in roster.indices {
    let row = roster[index]
    guard workEffectiveAwaitingOwnWork(session: row.session, summary: row.summary),
      busyLauncherIds.contains(row.session.id),
      let focus = rows[index], focus.resting
    else { continue }
    var waiting = WorkRowFocus(status: .waiting, holdsOut: false, missedWake: false)
    waiting.countsAsBusy = focus.countsAsBusy
    rows[index] = waiting
    if waiting.countsAsBusy { busyIds.insert(row.session.id) }
  }
  return roster.indices.map { index -> WorkRowFocus? in
    let row = roster[index]
    guard let focus = rows[index], focus.status == .done, !focus.missedWake,
      let launcher = workLauncherSessionId(row.session, summary: row.summary),
      launcher != row.session.id, busyIds.contains(launcher)
    else { return rows[index] }
    return nil
  }
}

func workRollUpLaneFocus(_ rows: [WorkRowFocus?]) -> WorkLaneFocusStatus? {
  rows.compactMap { $0?.status }.min()
}

/// Every live row busy or cleanly finished/seen, and at least one actually busy.
func workLaneFoldsIntoWorking(_ rows: [WorkRowFocus?]) -> Bool {
  var busy = 0
  for row in rows {
    guard let row else { continue }
    if row.holdsOut { return false }
    if (row.status == .working || row.status == .waiting) && row.countsAsBusy { busy += 1 }
  }
  return busy > 0
}

/// Count top-level finished/done agent chats (clean finishes, stopped, ended)
/// in `visibleSessions` for a folded lane, using its precomputed
/// `workLaneCountedFocus` rows so deferred busy-launcher helpers, resting
/// Waiting coordinators, nested rows, failures, missed wakes, and plain shells
/// are excluded. Mirrors desktop `countDoneAgentSessions`.
func workCountDoneAgentSessions(
  visibleSessions: [TerminalSessionSummary],
  roster: [WorkLaneRosterRow],
  focusRows: [WorkRowFocus?],
  nestedChildIds: Set<String>
) -> Int {
  guard !visibleSessions.isEmpty else { return 0 }
  var focusById: [String: WorkRowFocus?] = [:]
  focusById.reserveCapacity(roster.count)
  for (index, row) in roster.enumerated() where index < focusRows.count {
    focusById[row.session.id] = focusRows[index]
  }
  var count = 0
  for session in visibleSessions {
    guard isWorkAgentToolType(session.toolType), !nestedChildIds.contains(session.id) else { continue }
    guard let entry = focusById[session.id], let focus = entry else { continue }
    if focus.status == .done && !focus.failed && !focus.missedWake {
      count += 1
    }
  }
  return count
}

/// Lanes that came back out of the Working shelf, and when this phone saw it.
/// The first observation only records a baseline, so opening the list never
/// reshuffles it.
struct WorkLaneReturnState: Equatable {
  var folded: Set<String> = []
  var returnedAt: [String: Date] = [:]
  var initialized = false

  static let empty = WorkLaneReturnState()
}

func workNextLaneReturnState(
  _ previous: WorkLaneReturnState,
  foldedNow: Set<String>,
  presentLaneIds: Set<String>,
  now: Date
) -> WorkLaneReturnState {
  guard previous.initialized else {
    return WorkLaneReturnState(folded: foldedNow, returnedAt: [:], initialized: true)
  }
  var next = previous
  for laneId in previous.folded where !foldedNow.contains(laneId) && presentLaneIds.contains(laneId) {
    next.returnedAt[laneId] = now
  }
  for laneId in foldedNow { next.returnedAt.removeValue(forKey: laneId) }
  next.returnedAt = next.returnedAt.filter { presentLaneIds.contains($0.key) }
  next.folded = foldedNow
  return next
}

/// Float returned lanes to the front of the floatable run, newest first; every
/// other item keeps its order. Pins and the primary lane are never floatable.
func workFloatReturnedLanes<Item>(
  _ ordered: [Item],
  laneId: (Item) -> String?,
  returnedAt: [String: Date],
  canFloat: (Item) -> Bool
) -> [Item] {
  guard !returnedAt.isEmpty, let firstFloatable = ordered.firstIndex(where: canFloat) else { return ordered }
  func returnTime(_ item: Item) -> Date? { laneId(item).flatMap { returnedAt[$0] } }
  let returnedIndices = ordered.indices
    .filter { canFloat(ordered[$0]) && returnTime(ordered[$0]) != nil }
    .sorted { (returnTime(ordered[$0]) ?? .distantPast) > (returnTime(ordered[$1]) ?? .distantPast) }
  guard !returnedIndices.isEmpty else { return ordered }
  let returnedSet = Set(returnedIndices)
  var rest = ordered.indices.filter { !returnedSet.contains($0) }.map { ordered[$0] }
  let insertAt = rest.firstIndex(where: canFloat) ?? firstFloatable
  rest.insert(contentsOf: returnedIndices.map { ordered[$0] }, at: insertAt)
  return rest
}

/// When the user last left each session, keyed by session id. Session ids are
/// globally unique, so one store serves every project. Bounded to the newest
/// `limit` entries.
enum WorkSeenStore {
  static let key = "ade.work.seenAtBySessionId.v1"
  static let limit = 400

  private static let cacheLock = NSLock()
  /// Write-through in-memory cache for `UserDefaults.standard` so hot Work list
  /// rebuilds (on main or utility threads) never hit CFPreferences/UserDefaults
  /// or allocate 400 `Date` values on every rebuild.
  private static var standardCache: [String: Date]?

  static func load(_ defaults: UserDefaults = .standard) -> [String: Date] {
    if defaults === UserDefaults.standard {
      cacheLock.lock()
      if let cached = standardCache {
        cacheLock.unlock()
        return cached
      }
      cacheLock.unlock()
      let raw = (defaults.dictionary(forKey: key) as? [String: Double]) ?? [:]
      let loaded = raw.mapValues { Date(timeIntervalSince1970: $0) }
      cacheLock.lock()
      if standardCache == nil {
        standardCache = loaded
      }
      let result = standardCache ?? loaded
      cacheLock.unlock()
      return result
    }
    guard let raw = defaults.dictionary(forKey: key) as? [String: Double] else { return [:] }
    return raw.mapValues { Date(timeIntervalSince1970: $0) }
  }

  static func stamp(_ sessionIds: [String], at date: Date = Date(), defaults: UserDefaults = .standard) {
    guard !sessionIds.isEmpty else { return }
    let validIds = sessionIds.filter { !$0.isEmpty && workCloudLaunchId(routeSessionId: $0) == nil }
    guard !validIds.isEmpty else { return }
    let timestamp = date.timeIntervalSince1970

    if defaults === UserDefaults.standard {
      cacheLock.lock()
      defer { cacheLock.unlock() }
      var updatedDates: [String: Date]
      if let cached = standardCache {
        updatedDates = cached
      } else {
        let raw = (defaults.dictionary(forKey: key) as? [String: Double]) ?? [:]
        updatedDates = raw.mapValues { Date(timeIntervalSince1970: $0) }
      }
      for id in validIds {
        updatedDates[id] = date
      }
      if updatedDates.count > limit {
        updatedDates = Dictionary(
          uniqueKeysWithValues: updatedDates
            .sorted { $0.value > $1.value }
            .prefix(limit)
            .map { ($0.key, $0.value) }
        )
      }
      standardCache = updatedDates
      let raw = updatedDates.mapValues { $0.timeIntervalSince1970 }
      defaults.set(raw, forKey: key)
      return
    }

    var raw = (defaults.dictionary(forKey: key) as? [String: Double]) ?? [:]
    // A chat still starting on ADE Cloud has a route id no machine knows: nothing to mark.
    for id in validIds {
      raw[id] = timestamp
    }
    if raw.count > limit {
      raw = Dictionary(uniqueKeysWithValues: raw.sorted { $0.value > $1.value }.prefix(limit).map { ($0.key, $0.value) })
    }
    defaults.set(raw, forKey: key)
  }

  /// Clears both the persisted store and the in-memory write-through cache.
  static func clear(_ defaults: UserDefaults = .standard) {
    if defaults === UserDefaults.standard {
      cacheLock.lock()
      defer { cacheLock.unlock() }
      standardCache = [:]
      defaults.removeObject(forKey: key)
      return
    }
    defaults.removeObject(forKey: key)
  }
}
