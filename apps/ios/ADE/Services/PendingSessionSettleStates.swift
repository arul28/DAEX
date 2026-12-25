import Foundation

/// A settle-family change the phone has sent to the host and is still waiting on.
///
/// The phone does not write the settle columns into its replica — they are
/// host-authoritative, and a replicating write can defeat a host rejection by
/// CRDT merge. See the invariant in
/// `docs/features/terminals-and-sessions/README.md` ("Gotchas") for the full
/// argument. This overlay is what replaces that write: purely local, applied
/// when session rows are read, so the row responds immediately while the
/// command is in flight and nothing leaves the device.
///
/// `settle_source` is deliberately absent. No iOS surface reads it, so
/// overlaying it would buy nothing and only add a value to guess wrong.
struct PendingSessionSettleIntent: Equatable {
  /// The three things a settle-family command can ask for. Modelled as a closed
  /// set rather than per-column optionals so an intent cannot be built that
  /// means nothing, and so each one's confirmation rule is stated once.
  enum Kind: Equatable {
    /// `timestamp` is only what we display while waiting; the host stamps its own.
    case settle(timestamp: String)
    case unsettle
    case override(String?)
  }

  var kind: Kind
  /// When the command was sent, on the MONOTONIC clock
  /// (`ProcessInfo.processInfo.systemUptime`), for the staleness backstop.
  /// Deliberately not wall clock: an NTP correction or a manual time change
  /// would otherwise expire a fresh overlay the instant time jumps forward, or
  /// hold one far past the promised window when it jumps back. Same reasoning
  /// as `backgroundedAtUptime` in `SyncService`. The displayed settle timestamp
  /// stays a real `Date` — that one is shown to the user, not measured with.
  var startedAtUptime: TimeInterval
  /// Identifies this specific command, so a slow one's failure cannot retire an
  /// intent the user has since replaced. Assigned by `begin`.
  fileprivate var token: UInt64 = 0
  /// The row as it stood when the command was sent, and whether it has moved
  /// since. Matching the intent is not enough on its own: two commands can
  /// overlap (settle, then unsettle before the settle lands), and the newer
  /// one's target value can be exactly what the stale row still holds. Without
  /// a baseline it would confirm against the state it was issued *from* and
  /// retire immediately, letting the first command's changeset paint the row
  /// while the user's later intent is still in flight. `nil` means the row was
  /// unknown at begin, in which case value equality alone has to do.
  fileprivate var baseline: Baseline?
  fileprivate var sawRowChange = false
  /// The override as it was PRESENTED to the user when this command was issued
  /// — the raw row with any intent this one replaced already applied over it.
  /// An unsettle's override branch has to follow what the user acted on, not
  /// the stale row: a settle overlay has already cleared a keep-active pin that
  /// the row still carries, and the host will clear it too when it processes the
  /// commands in order. Outer `nil` means the row was unknown at begin.
  fileprivate var presentedOverride: String??
  /// Set when this intent replaced one that was still in flight.
  ///
  /// With two or more commands outstanding, a replicated row change cannot be
  /// attributed to a particular command: `settle → unsettle → settle` sends the
  /// first settle's changeset, which both moves the row off this intent's
  /// baseline and matches it, so movement would confirm the wrong command and
  /// the row would then flip when the intervening unsettle replicated.
  ///
  /// The phone has no per-command marker to fix that — the host's lifecycle
  /// revision is host-local. So an intent in this state is deliberately NOT
  /// confirmable: it keeps showing what the user last asked for and yields to
  /// the replicated truth at the backstop, by which point the whole run has
  /// converged. Briefly trailing the truth beats confidently showing the wrong
  /// command's result.
  fileprivate var replacedInFlight = false
  /// True until the command's own request returns. The backstop bounds the wait
  /// for the CHANGESET, so it must not run while the request itself is still
  /// legitimately outstanding — the request may take longer than `staleAfter`,
  /// and an intent the sweep has already removed cannot be restored by
  /// restarting its window afterwards.
  fileprivate var awaitingResponse = true
  /// The durable queue entry this command became, when it was queued offline.
  /// Replay outcomes are matched on this rather than the session id: two
  /// commands for one session can be queued together, and the first replay's
  /// completion must not resolve the second's intent.
  fileprivate var queuedOperationId: String?

  struct Baseline: Equatable {
    var settledAt: String?
    var settleOverride: String?
  }

  static func settle(uptime: TimeInterval, timestamp: String) -> PendingSessionSettleIntent {
    PendingSessionSettleIntent(kind: .settle(timestamp: timestamp), startedAtUptime: uptime)
  }

  static func unsettle(uptime: TimeInterval) -> PendingSessionSettleIntent {
    PendingSessionSettleIntent(kind: .unsettle, startedAtUptime: uptime)
  }

  static func settleOverride(_ value: String?, uptime: TimeInterval) -> PendingSessionSettleIntent {
    PendingSessionSettleIntent(kind: .override(value), startedAtUptime: uptime)
  }

  func applied(to session: TerminalSessionSummary) -> TerminalSessionSummary {
    var next = session
    switch kind {
    case .settle(let timestamp):
      // A declared settle also clears any override host-side, including an
      // `"active"` pin — `sessionService.settleMany` / `settleSession` both set
      // `settle_override = null` unconditionally, so that a pin cannot silently
      // veto the settle the user just asked for.
      next.settledAt = timestamp
      next.settleOverride = nil
    case .unsettle:
      next.settledAt = nil
      // The host clears a `"settled"` override and PRESERVES an `"active"` pin
      // (`settle_override = case when settle_override = 'settled' then null else
      // settle_override end`). Which branch it takes is decided by the value in
      // the row when the host gets there, so we can predict it exactly rather
      // than guess — and must, because a row settled purely BY that pin has a
      // null `settled_at` already, so clearing the timestamp alone would show
      // the user nothing at all.
      //
      // `presentedOverride`, not the live row: if this unsettle replaced a
      // settle that has not landed yet, the host will clear the pin as part of
      // that settle, so reading the stale row here would resurrect a pin that
      // is on its way out.
      if let presented = presentedOverride {
        next.settleOverride = presented == "settled" ? nil : presented
      } else if PendingSessionSettleIntent.normalized(session.settleOverride) == "settled" {
        next.settleOverride = nil
      }
    case .override(let value):
      next.settleOverride = value
    }
    return next
  }

  /// Whether the host's replicated row now reflects this intent.
  func isSatisfied(by session: TerminalSessionSummary) -> Bool {
    let settledAt = PendingSessionSettleIntent.normalized(session.settledAt)
    let override = PendingSessionSettleIntent.normalized(session.settleOverride)
    switch kind {
    case .settle:
      // `settled_at` carries the HOST's timestamp, so only its presence is ours
      // to predict — matching the exact string would never resolve. The cleared
      // override is ours to predict, because the host always clears it.
      return settledAt != nil && override == nil
    case .unsettle:
      // A `"settled"` pin still on the row means the host has not applied the
      // unsettle yet, even though `settled_at` may already read null.
      return settledAt == nil && override != "settled"
    case .override(let value):
      // Unlike the settle timestamp, this is an exact value we asked for.
      return override == PendingSessionSettleIntent.normalized(value)
    }
  }

  fileprivate func currentBaseline(of session: TerminalSessionSummary) -> Baseline {
    Baseline(
      settledAt: PendingSessionSettleIntent.normalized(session.settledAt),
      settleOverride: PendingSessionSettleIntent.normalized(session.settleOverride)
    )
  }

  fileprivate static func normalized(_ value: String?) -> String? {
    guard let trimmed = value?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty else { return nil }
    return trimmed
  }
}

/// The set of in-flight settle intents, keyed by session id.
///
/// Deliberately a plain value type with no I/O: the whole point is that this
/// state never touches SQLite and so can never replicate.
struct PendingSessionSettleStates: Equatable {
  /// Backstop for an intent whose confirming changeset never arrives — a host
  /// that applied the settle but dropped the connection before replicating it,
  /// say. The overlay is a bridge across one round trip, not durable state, so
  /// it expires rather than lying indefinitely. Measures reachable time, not
  /// wall clock — see `holdBackstop`.
  static let staleAfter: TimeInterval = 20

  private var intents: [String: PendingSessionSettleIntent] = [:]
  private var nextToken: UInt64 = 0

  init() {}

  var isEmpty: Bool { intents.isEmpty }

  subscript(sessionId: String) -> PendingSessionSettleIntent? { intents[sessionId] }

  /// Replaces any intent already in flight for the session: the newest command
  /// is the one the user is waiting on. Returns the token that identifies it.
  @discardableResult
  mutating func begin(
    _ intent: PendingSessionSettleIntent,
    for sessionId: String,
    baseline: TerminalSessionSummary?
  ) -> UInt64 {
    nextToken &+= 1
    var stamped = intent
    stamped.token = nextToken
    stamped.baseline = baseline.map { stamped.currentBaseline(of: $0) }
    // What the user was looking at when they issued this: the row with any
    // intent this one replaces already applied over it.
    stamped.presentedOverride = baseline.map { row in
      PendingSessionSettleIntent.normalized((intents[sessionId]?.applied(to: row) ?? row).settleOverride)
    }
    stamped.replacedInFlight = intents[sessionId] != nil
    intents[sessionId] = stamped
    return nextToken
  }

  /// Drop an intent because its command failed. The row snaps back to whatever
  /// the host actually has, which is the honest answer.
  ///
  /// Scoped by token: two commands for one session can overlap (tap "Keep
  /// active", then "Settle" before the first returns), and the loser's failure
  /// must not retire the intent the user is now waiting on.
  mutating func clear(_ sessionId: String, token: UInt64) {
    guard intents[sessionId]?.token == token else { return }
    intents.removeValue(forKey: sessionId)
  }

  /// Drop whatever is in flight for a session: a newer choice went elsewhere.
  mutating func forget(_ sessionId: String) {
    intents.removeValue(forKey: sessionId)
  }

  /// Restart one intent's window because its command has just been answered.
  ///
  /// `staleAfter` bounds the wait for the CHANGESET, not the round trip: the
  /// request itself may legitimately run to its own (longer) timeout, and
  /// expiring at 20s while the command is still valid would snap the row back
  /// and then flip it again when the host succeeded. Token-scoped so a slow
  /// command cannot extend an intent the user has since replaced.
  mutating func restartBackstop(for sessionId: String, token: UInt64, uptime: TimeInterval) {
    guard intents[sessionId]?.token == token else { return }
    intents[sessionId]?.awaitingResponse = false
    intents[sessionId]?.startedAtUptime = uptime
  }

  /// Bind an intent to the durable queue entry its command became.
  mutating func attachQueuedOperation(_ operationId: String, for sessionId: String, token: UInt64) {
    guard intents[sessionId]?.token == token else { return }
    intents[sessionId]?.queuedOperationId = operationId
  }

  /// A durably-queued command has now been replayed and answered. Until this,
  /// the `queued` sentinel is not an answer — the host has not seen the command
  /// at all — so the intent stays outstanding rather than starting a window it
  /// could expire inside while the replay is still running.
  mutating func markAnswered(forOperation operationId: String, uptime: TimeInterval) {
    guard let key = key(forOperation: operationId) else { return }
    intents[key]?.awaitingResponse = false
    intents[key]?.startedAtUptime = uptime
  }

  /// The replay failed terminally — the host refused it. Retire the intent
  /// rather than leave it outstanding, which would paint a refused state
  /// indefinitely because an outstanding intent cannot expire.
  @discardableResult
  mutating func clear(forOperation operationId: String) -> Bool {
    guard let key = key(forOperation: operationId) else { return false }
    intents.removeValue(forKey: key)
    return true
  }

  private func key(forOperation operationId: String) -> String? {
    intents.first { $0.value.queuedOperationId == operationId }?.key
  }

  /// Forget everything in flight — used when the ground the overlay refers to
  /// moves, e.g. a project or host switch, where the session ids it holds no
  /// longer describe what is on screen.
  mutating func removeAll() {
    intents.removeAll()
  }

  /// Hold every deadline open because the host is unreachable.
  ///
  /// Nothing can confirm an intent while we cannot talk to the host, so ageing
  /// one out would only mean forgetting a command that is still on its way: a
  /// settle taken offline is durably queued by `enqueueOperation` and can sit
  /// for minutes.
  ///
  /// The deadline is sampled at each read rather than integrated, so a flapping
  /// connection can stretch the real elapsed time well past `staleAfter`. That
  /// is the safe direction — the durable queue means the command is still
  /// coming — and it is why `staleAfter` is a backstop rather than a promise.
  ///
  /// Returns nothing on purpose — this can never resolve an intent, so it can
  /// never be a reason to repaint.
  mutating func holdBackstop(uptime: TimeInterval) {
    for key in intents.keys {
      intents[key]?.startedAtUptime = uptime
    }
  }

  /// Drop intents the host has now confirmed, plus any that outlived the
  /// backstop. Sessions absent from `sessions` are left alone — a partial or
  /// scoped read must not be mistaken for "the host disagrees".
  ///
  /// Returns whether anything was retired, so the caller can repaint — an
  /// expiry changes what the row should show and no database write accompanies
  /// it.
  @discardableResult
  mutating func prune(against sessions: [TerminalSessionSummary], uptime: TimeInterval) -> Bool {
    guard !intents.isEmpty else { return false }
    let before = intents.count
    for session in sessions {
      guard var intent = intents[session.id] else { continue }
      if let baseline = intent.baseline, !intent.sawRowChange {
        if intent.currentBaseline(of: session) != baseline {
          intent.sawRowChange = true
          intents[session.id] = intent
        }
      }
      let movedSinceCommand = intent.baseline == nil || intent.sawRowChange
      guard !intent.replacedInFlight, movedSinceCommand, intent.isSatisfied(by: session) else { continue }
      intents.removeValue(forKey: session.id)
    }
    intents = intents.filter { entry in
      entry.value.awaitingResponse
        || uptime - entry.value.startedAtUptime < PendingSessionSettleStates.staleAfter
    }
    return intents.count != before
  }

  func apply(to session: TerminalSessionSummary) -> TerminalSessionSummary {
    guard let intent = intents[session.id] else { return session }
    return intent.applied(to: session)
  }

  func apply(to sessions: [TerminalSessionSummary]) -> [TerminalSessionSummary] {
    guard !intents.isEmpty else { return sessions }
    return sessions.map { apply(to: $0) }
  }
}

/// Changes the account took for a session while its own computer slept, from
/// this phone or another device: a name, a pin, a snooze, a settle, a
/// Workstream Group (`groupValue`) or a Lead role (`leadValue`). Shown
/// over the focused computer's rows, which are this phone's own copy, until
/// that computer makes the change.
///
/// Never written to that copy: it replicates, so an old tap here would undo a
/// newer one made on another device. An edit ends when a newer one replaces it,
/// when the computer is back and its row says the same, or a short while after
/// that. A row that merely moved ends nothing: a change from before the sleep
/// can still arrive before the computer makes this one.
struct AccountSessionEdits: Codable, Equatable {
  enum Field: String, Codable, CaseIterable { case title, pinned, snoozedUntil, settledAt, workGroup, lead }

  private struct Edit: Codable, Equatable {
    let value: String?
    let madeAt: Date
    /// The account's key of the computer that has the session.
    var machineKey: String
    /// When that computer was back, on the monotonic clock of this launch.
    var backAtUptime: TimeInterval?

    enum CodingKeys: String, CodingKey { case value, madeAt, machineKey }
  }

  private var edits: [String: [Field: Edit]] = [:]
  /// What the account's list said of each chat when this phone last had a live
  /// link to its computer, so when the phone's own copy was up to date. A field
  /// that changed since then, and came back to what the copy says, holds `changedSince`.
  private var heard: [String: [Field: String]] = [:]
  /// No list says this, so such a field is compared with the copy each time:
  /// the same change can come again, and a late write can still move the copy.
  private static let changedSince = "\u{0}"

  var isEmpty: Bool { edits.isEmpty }

  /// Some edit's computer is back and has not answered yet.
  var isWaitingForComputer: Bool {
    edits.values.contains { $0.values.contains { $0.backAtUptime != nil } }
  }

  /// A tap on this phone the account took for a session of `machineKey`. The newest one wins.
  mutating func note(_ change: CloudSessionEdit, for sessionId: String, on machineKey: String, now: Date = Date()) {
    guard let (field, value) = Self.fieldAndValue(change, now: now) else { return }
    edits[sessionId, default: [:]][field] = Edit(value: value, madeAt: now, machineKey: machineKey.lowercased())
  }

  /// The account's list was read again. Its rows carry the newest change of
  /// any device, so an edit follows its row. It dates no change, but a
  /// computer at rest makes none: what a row of the open computer
  /// (`machineKey`) says differently since the last live link is newer than
  /// this phone's copy (`copy`). A chat never heard over a live link has only
  /// that copy to differ from: there a pin, snooze, settle, group or role the
  /// account has counts. A missing one doesn't (an older DAEX saved rows without
  /// it), nor does a name, which the two can word differently. A row that says
  /// nothing of a group or a role changes none. What says the same as the copy
  /// again, or is empty with no copy on this phone to take it from, leaves no
  /// edit: it would hide what the chat gets later. Returns whether what shows
  /// here changed.
  mutating func hear(
    _ rows: [CloudSavedChatRow],
    openMachineKey machineKey: String,
    live: Bool,
    resting: Bool,
    now: Date = Date(),
    copy: (String) -> TerminalSessionSummary?
  ) -> Bool {
    let editsBefore = edits
    let listed = Set(rows.map(\.chatId))
    heard = heard.filter { listed.contains($0.key) }
    for row in rows {
      let rowMachineKey = row.machineKey.lowercased()
      let ofOpenComputer = rowMachineKey == machineKey.lowercased()
      guard ofOpenComputer || edits[row.chatId] != nil else { continue }
      // A chat that moved is answered by the computer that has it now.
      for field in Field.allCases { edits[row.chatId]?[field]?.machineKey = rowMachineKey }
      let says = Self.values(
        title: row.title, pinned: row.pinned, snoozedUntil: row.snoozedUntil, settledAt: row.settledAt,
        group: row.saysWorkGroup ? Self.groupValue(row.workGroup) : nil,
        lead: row.saysLead ? Self.leadValue(row.lead) : nil
      )
      let before = heard[row.chatId]
      if ofOpenComputer, live || (before == nil && resting) { heard[row.chatId] = says }
      // The computer itself is the newest word now; the edits run out.
      if ofOpenComputer, live { continue }
      let changed = Field.allCases.filter { field in
        if field == .workGroup || field == .lead, says[field] == nil { return false }
        if let edit = edits[row.chatId]?[field] { return edit.value != says[field] }
        guard ofOpenComputer, resting else { return false }
        guard let before else { return field != .title && says[field] != nil }
        return before[field] != says[field]
      }
      guard !changed.isEmpty else { continue }
      let copied = copy(row.chatId)
      let copiedSays = copied.map {
        Self.values(
          title: $0.title, pinned: $0.pinned, snoozedUntil: $0.snoozedUntil, settledAt: $0.settledAt,
          group: Self.groupValue($0.workGroup), lead: Self.leadValue($0.lead)
        )
      }
      for field in changed {
        // A copy can be settled, or kept active, by its override alone: `says` knows.
        let differs = copied.map { copiedSays?[field] != says[field] || !Self.says(says[field], field, $0) }
          ?? (says[field]?.isEmpty == false)
        if !ofOpenComputer || differs {
          edits[row.chatId, default: [:]][field] = Edit(value: says[field], madeAt: now, machineKey: rowMachineKey)
        } else {
          drop(field, for: row.chatId)
          if before != nil { heard[row.chatId]?[field] = Self.changedSince }
        }
      }
    }
    return edits != editsBefore
  }

  mutating func drop(_ field: Field, for sessionId: String) {
    guard edits[sessionId]?[field] != nil else { return }
    edits[sessionId]?[field] = nil
    if edits[sessionId]?.isEmpty == true { edits[sessionId] = nil }
  }

  /// `drop` taken back: the change `before` had shows again, unless another one does by now.
  mutating func restore(_ field: Field, for sessionId: String, from before: AccountSessionEdits) {
    guard edits[sessionId]?[field] == nil, let edit = before.edits[sessionId]?[field] else { return }
    edits[sessionId, default: [:]][field] = edit
  }

  /// `liveMachineKey`: the open computer, whose rows these are, while it is
  /// connected. An edit waits for its own computer only. Its time runs out for
  /// an edit of a project that is no longer open too, or the sweep that waits
  /// for it would never end. Returns whether an edit ended, so the caller can repaint.
  mutating func prune(against rows: [TerminalSessionSummary], liveMachineKey: String?, uptime: TimeInterval) -> Bool {
    var ended = false
    for (sessionId, fields) in edits {
      let row = rows.first { $0.id == sessionId }
      for (field, edit) in fields {
        let live = edit.machineKey == liveMachineKey?.lowercased()
        let backAt = live ? edit.backAtUptime ?? (row == nil ? nil : uptime) : nil
        let answered = row.map { Self.says(edit.value, field, $0) } ?? false
        if let backAt, answered || uptime - backAt >= PendingSessionSettleStates.staleAfter {
          drop(field, for: sessionId)
          ended = true
        } else {
          edits[sessionId]?[field]?.backAtUptime = backAt
        }
      }
    }
    return ended
  }

  func apply(to row: TerminalSessionSummary) -> TerminalSessionSummary {
    (edits[row.id] ?? [:]).reduce(row) { Self.applied($1.key, $1.value.value, to: $0) }
  }

  func apply(to rows: [TerminalSessionSummary]) -> [TerminalSessionSummary] {
    guard !edits.isEmpty else { return rows }
    return rows.map { apply(to: $0) }
  }

  static func field(of change: CloudSessionEdit) -> Field? { fieldAndValue(change, now: Date())?.0 }

  private static func fieldAndValue(_ change: CloudSessionEdit, now: Date) -> (Field, String?)? {
    switch change {
    case .title(let title): return (.title, title)
    case .pinned(let pinned): return (.pinned, pinned ? "1" : nil)
    case .snoozedUntil(let until): return (.snoozedUntil, until)
    case .settled(let settled):
      return (.settledAt, settled ? now.formatted(Date.ISO8601FormatStyle(includingFractionalSeconds: true)) : nil)
    case .workGroup(let group): return (.workGroup, groupValue(group))
    case .deleted: return nil
    }
  }

  /// A group as an edit's value: its stored text, or "" for "in no group",
  /// which a row that says nothing of groups is not.
  private static func groupValue(_ group: SessionWorkGroup?) -> String {
    SessionWorkGroupCoding.encode(group) ?? ""
  }

  /// A Lead role as an edit's value, said the way a group is.
  private static func leadValue(_ lead: SessionLeadConfig?) -> String {
    SessionLeadConfigCoding.encode(lead) ?? ""
  }

  private static func values(
    title: String?, pinned: Bool, snoozedUntil: String?, settledAt: String?, group: String?, lead: String?
  ) -> [Field: String] {
    var values: [Field: String] = [:]
    values[.title] = title
    values[.pinned] = pinned ? "1" : nil
    values[.snoozedUntil] = snoozedUntil
    values[.settledAt] = settledAt
    values[.workGroup] = group
    values[.lead] = lead
    return values
  }

  /// Whether a row already shows an edit. A settle counts by itself: the
  /// computer stamps its own time.
  private static func says(_ value: String?, _ field: Field, _ row: TerminalSessionSummary) -> Bool {
    switch field {
    case .title: return value == nil || row.title == value
    case .pinned: return row.pinned == (value != nil)
    case .snoozedUntil: return row.snoozedUntil == value
    case .settledAt:
      return (row.settledAt != nil) == (value != nil) && row.settleOverride != (value == nil ? "settled" : "active")
    case .workGroup: return groupValue(row.workGroup) == value
    case .lead: return leadValue(row.lead) == value
    }
  }

  private static func applied(_ field: Field, _ value: String?, to row: TerminalSessionSummary) -> TerminalSessionSummary {
    var next = row
    switch field {
    case .title: next.title = value ?? row.title
    case .pinned: next.pinned = value != nil
    case .snoozedUntil:
      next.snoozedUntil = value
      next.wokeAt = nil
      next.wokeReason = nil
    case .settledAt:
      // As the host does it: a settle clears any pin of the state, an
      // unsettle clears only a "settled" one.
      next.settledAt = value
      if value != nil || row.settleOverride == "settled" { next.settleOverride = nil }
    case .workGroup: next.workGroup = SessionWorkGroupCoding.decode(value)
    case .lead: next.lead = SessionLeadConfigCoding.decode(value)
    }
    return next
  }

  // MARK: Saved on this phone

  private static let defaultsKey = "ade.sync.accountSessionEdits.v1"

  /// The last launch's edits. One whose computer never came back goes after a month.
  static func saved(now: Date = Date()) -> AccountSessionEdits {
    guard let data = UserDefaults.standard.data(forKey: defaultsKey),
          var saved = try? JSONDecoder().decode(AccountSessionEdits.self, from: data) else { return AccountSessionEdits() }
    saved.edits = saved.edits
      .mapValues { $0.filter { now.timeIntervalSince($0.value.madeAt) < 30 * 24 * 3_600 } }
      .filter { !$0.value.isEmpty }
    return saved
  }

  func save() {
    guard self != AccountSessionEdits(), let data = try? JSONEncoder().encode(self) else {
      UserDefaults.standard.removeObject(forKey: Self.defaultsKey)
      return
    }
    UserDefaults.standard.set(data, forKey: Self.defaultsKey)
  }
}

/// The order of a person's changes to one field of one session on this phone.
/// A change takes its number at the tap. Answers can overlap: one that comes
/// after a newer change's shows nothing.
struct SessionEditOrder {
  private var taken: UInt64 = 0
  private var newest: [String: [AccountSessionEdits.Field: UInt64]] = [:]

  mutating func take() -> UInt64 {
    taken &+= 1
    return taken
  }

  /// Whether change `number` may show now: nothing newer does. It is the newest one then.
  mutating func shows(_ number: UInt64, _ field: AccountSessionEdits.Field, for sessionId: String) -> Bool {
    guard number >= newest[sessionId]?[field] ?? 0 else { return false }
    newest[sessionId, default: [:]][field] = number
    return true
  }

  mutating func shows(_ number: UInt64, _ edit: CloudSessionEdit, for sessionId: String) -> Bool {
    // A delete ends every other change.
    guard let field = AccountSessionEdits.field(of: edit) else { return true }
    return shows(number, field, for: sessionId)
  }

  func isNewest(_ number: UInt64, _ field: AccountSessionEdits.Field, for sessionId: String) -> Bool {
    newest[sessionId]?[field] == number
  }

  /// The account changed: no change of the last one may come back.
  mutating func forget() { newest = [:] }
}
